import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { strToU8, zipSync } from "fflate";
import type { WordEntry } from "../../types";

const id = "12345678-1234-4234-8234-000000000001";
const sourceId = `ownerupload:${id}`;
const title = "My journal";
const passage = "The apartment was quiet.";
const rendition = "kokoro-af-heart";
const build = "1234567890abcdef";
const readingUrl = `/source/${id}?upload=1`;
const detailUrl = `/book/user-book/${id}`;
const listenUrl = `/read/user-book/${id}`;
const route = `**/api/v1/books/user-book/${id}`;
const author = "The writer";
const creator = { id: "creator-account", email: "creator@example.com", admin: true };
const articleNote = "Comparison of two drying methods.";
const articleRowNote = "Row one, air drying, eight minutes.";
const section = {
	sequence: 1,
	section_type: "chapter",
	ordinal: 1,
	display_label: "Chapter I",
	display_title: "",
	filename: "section-01.m4a",
	duration_seconds: 12,
	word_count: 4,
};

const epub = zipSync({
	"META-INF/container.xml": strToU8('<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>'),
	"book.opf": strToU8('<package><manifest><item id="one" href="one.xhtml"/></manifest><spine><itemref idref="one"/></spine></package>'),
	"one.xhtml": strToU8(`<html><body><h1>Chapter I</h1><p>${passage}</p>
		<figure data-article-table="">
			<table id="article-table-1" aria-describedby="article-table-note-1">
				<thead><tr><th>Method</th><th>Time</th><th>Result</th><th>Version</th><th>Remark</th></tr></thead>
				<tbody><tr><td>Air drying</td><td>8.0 min</td><td>Dry</td><td>5.70</td><td>Ready for storage</td></tr>
				<tr><td>Oven drying</td><td>4 min</td><td>Dry</td><td></td><td>Cooling required</td></tr></tbody>
			</table>
			<div id="article-table-note-1" data-article-table-note=""><p>${articleNote}</p><p>${articleRowNote}</p></div>
		</figure>
		<aside data-article-attribution=""><p>Source: https://example.test/drying</p><p>Captured: 2026-12-21</p></aside>
	</body></html>`),
});

async function mockFinishedBook(page: Page, isVisible: () => boolean, withArticle = false) {
	const manifest = {
		title,
		author,
		source: "owner",
		renditions: {
			[rendition]: {
				voice: "af_heart",
				engine: "kokoro",
				display: "Heart",
				current_build: build,
				available_builds: [build],
				total_duration_seconds: 12,
				sections: [section],
			},
		},
	};
	const missing = {
		status: 404,
		json: { error: { code: "NOT_FOUND", message: "Book not found" } },
	};
	await page.route(route, (request) =>
		request.fulfill(isVisible() ? { json: manifest } : missing),
	);
	await page.route(`${route}/builds`, (request) =>
		request.fulfill(isVisible() ? { json: { ...manifest, renditions: {} } } : missing),
	);
	await page.route(`${route}/cover`, (request) => request.fulfill({ status: 404 }));
	const noteWords: WordEntry[] = [
		{ word: "Comparison", start: 0, end: 4, region: "body", chunk_idx: 1 },
	];
	await page.route(`${route}/sections/1?*`, (request) =>
		request.fulfill(isVisible() ? {
			json: {
				...section,
				heading: { display_label: "Chapter I", display_title: "", spoken_text: "Chapter one" },
				chunks: withArticle ? [passage, articleNote, articleRowNote] : [passage],
				words: withArticle ? noteWords : [],
			},
		} : missing),
	);
	const audio = await readFile(resolve(__dirname, "../../../worker/tests/browser/playback.m4a"));
	await page.route(`${route}/sections/1/audio?*`, (request) =>
		request.fulfill(isVisible() ? { body: audio, contentType: "audio/mp4" } : missing),
	);
}

async function mockArticleUpload(page: Page, isReady: () => boolean) {
	await page.route(`**/api/v1/uploads/${id}`, (request) =>
		request.fulfill({
			json: {
				id,
				source_id: sourceId,
				title,
				author,
				language: "en",
				format: "article",
				visibility: "private",
				reading_ready: true,
				job_id: "uploaded-job",
			},
		}),
	);
	await page.route(`**/api/v1/uploads/${id}/reading`, (request) =>
		request.fulfill({ body: Buffer.from(epub), contentType: "application/epub+zip" }),
	);
	await page.route("**/api/v1/generation-jobs/uploaded-job", (request) =>
		request.fulfill({
			json: {
				id: "uploaded-job",
				source_id: sourceId,
				state: isReady() ? "completed" : "running",
				stage: isReady() ? "completed" : "synthesis",
				mode: "standard",
			},
		}),
	);
}

test("uploader reads and hears an article table note before losing access on session expiry", async ({ page }) => {
	let inAccount = true;
	let ready = false;
	let publicJobRequests = 0;
	await page.setViewportSize({ width: 320, height: 720 });
	await page.route("**/api/v1/auth/session", (request) =>
		request.fulfill({ json: { user: inAccount ? creator : null, csrf: "csrf", nonce: "nonce" } }),
	);
	await mockFinishedBook(page, () => inAccount && ready, true);
	await mockArticleUpload(page, () => ready);
	await page.route("**/api/v1/generation-jobs", (request) => {
		publicJobRequests++;
		return request.fulfill({ status: 400 });
	});
	await page.addInitScript(() => {
		const media = new Set<HTMLMediaElement>();
		Object.assign(window, { testUploadMedia: media });
		const play = HTMLMediaElement.prototype.play;
		HTMLMediaElement.prototype.play = function () {
			media.add(this);
			return play.call(this);
		};
	});
	await page.goto(readingUrl);
	await expect(page.getByText(title)).toBeVisible();
	await expect(page.getByText(passage)).toBeVisible();
	await expect(page.getByText(/Hooting/)).toBeVisible();
	const table = page.getByRole("table", { name: "Article table" });
	await expect(table.getByRole("columnheader")).toHaveText(["Method", "Time", "Result", "Version", "Remark"]);
	await expect(table.getByRole("row").nth(1).getByRole("cell")).toHaveText(["Air drying", "8.0 min", "Dry", "5.70", "Ready for storage"]);
	await expect(table.getByRole("row").nth(2).getByRole("cell")).toHaveText(["Oven drying", "4 min", "Dry", "", "Cooling required"]);
	await expect(table).toHaveAccessibleDescription(`${articleNote} ${articleRowNote}`);
	await expect(page.getByText(articleNote, { exact: true })).toHaveCount(1);
	await expect(page.getByText("Source: https://example.test/drying", { exact: true })).toBeVisible();
	await expect(page.getByRole("link", { name: /example\.test/ })).toHaveCount(0);
	const scrollArea = page.getByRole("region", { name: "Table scroll area" });
	await expect(scrollArea).toHaveAttribute("tabindex", "0");
	await scrollArea.focus();
	await page.keyboard.press("ArrowRight");
	await expect.poll(() => scrollArea.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
	expect(page.url()).not.toContain(encodeURIComponent(title));
	expect(publicJobRequests).toBe(0);

	ready = true;
	await page.reload();
	await page.getByRole("button", { name: "Start Listening" }).click();
	await expect(page).toHaveURL(new RegExp(listenUrl));
	await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
	const noteWord = page.getByText("Comparison", { exact: true });
	await expect(noteWord.locator("..")).toHaveText(articleNote);
	await expect(noteWord).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
	inAccount = false;
	await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
	await expect(page.getByText("Book not found")).toBeVisible();
	await expect(page.getByText(passage)).toHaveCount(0);
	await expect(page.getByText(articleNote)).toHaveCount(0);
	expect(await page.evaluate(() => {
		const media = Array.from(
			(window as unknown as { testUploadMedia: Set<HTMLMediaElement> }).testUploadMedia,
		);
		return media.length > 0 && media.every((element) => element.paused && !element.getAttribute("src"));
	})).toBe(true);

	await page.goBack();
	await expect(page).toHaveURL(new RegExp(`/source/${id}`));
	await expect(page.getByText("Book not found")).toBeVisible();
	await expect(page.getByText(title)).toHaveCount(0);
	await expect(page.getByText(passage)).toHaveCount(0);
	await expect(table).toHaveCount(0);
	await expect(page.getByText(articleNote)).toHaveCount(0);
});

test("signing out in another tab clears the article table and note", async ({ page, context }) => {
	let signedIn = true;
	await context.route("**/api/v1/auth/session", (request) =>
		request.fulfill({ json: { user: signedIn ? creator : null, csrf: "csrf", nonce: "nonce" } }),
	);
	await context.route("**/api/v1/auth/logout", async (request) => {
		signedIn = false;
		await request.fulfill({ json: { user: null, csrf: "guest-csrf", nonce: "guest-nonce" } });
	});
	await mockArticleUpload(page, () => false);
	await page.goto(readingUrl);
	await expect(page.getByRole("table", { name: "Article table" })).toBeVisible();

	const accountPage = await context.newPage();
	await mockFinishedBook(accountPage, () => signedIn);
	await accountPage.goto(detailUrl);
	await accountPage.getByRole("button", { name: "Account", exact: true }).click();
	await accountPage.getByRole("button", { name: "Sign out", exact: true }).click();
	await expect(page.getByRole("table", { name: "Article table" })).toHaveCount(0);
	await expect(page.getByText(articleNote)).toHaveCount(0);
	await expect(page.getByText("Book not found")).toBeVisible();
});

test("a guest can open the finished public text and audio", async ({ page }) => {
	await page.route("**/api/v1/auth/session", (request) =>
		request.fulfill({ json: { user: null, csrf: "csrf", nonce: "nonce" } }),
	);
	await mockFinishedBook(page, () => true);
	await page.goto(detailUrl);
	await expect(page.getByText(title)).toBeVisible();
	await expect(page.getByRole("link", { name: "Download EPUB" })).toBeVisible();
	await expect(page.getByText("Manage book", { exact: true })).toHaveCount(0);
	await page.getByRole("button", { name: "Start Listening" }).click();
	await expect(page).toHaveURL(new RegExp(listenUrl));
	await expect(page.getByText(passage)).toBeVisible();
	await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
});

test("signing out hides the private book while the server revokes the session", async ({ page }) => {
	let signedIn = true;
	let finishLogout!: () => void;
	const logout = new Promise<void>((resolve) => { finishLogout = resolve; });
	await page.route("**/api/v1/auth/session", (request) =>
		request.fulfill({ json: { user: signedIn ? creator : null, csrf: "csrf", nonce: "nonce" } }),
	);
	await page.route("**/api/v1/auth/logout", async (request) => {
		await logout;
		signedIn = false;
		await request.fulfill({ json: { user: null, csrf: "guest-csrf", nonce: "guest-nonce" } });
	});
	await mockFinishedBook(page, () => signedIn);
	await page.goto(detailUrl);
	await expect(page.getByText(title)).toBeVisible();
	await page.getByRole("button", { name: "Account", exact: true }).click();
	await page.getByRole("button", { name: "Sign out", exact: true }).click();
	try {
		await expect(page.getByText(title)).toHaveCount(0);
		await expect(page.getByRole("link", { name: "Download EPUB" })).toHaveCount(0);
	} finally {
		finishLogout();
	}
	await expect(page.getByText("Book not found")).toBeVisible();
});
