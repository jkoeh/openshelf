import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { strToU8, zipSync } from "fflate";

const id = "12345678-1234-4234-8234-000000000001";
const sourceId = `upload:${id}`;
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
	"one.xhtml": strToU8(`<html><body><h1>Chapter I</h1><p>${passage}</p></body></html>`),
});

async function mockFinishedBook(page: Page, isVisible: () => boolean) {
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
	await page.route(`${route}/sections/1?*`, (request) =>
		request.fulfill(isVisible() ? {
			json: {
				...section,
				heading: { display_label: "Chapter I", display_title: "", spoken_text: "Chapter one" },
				chunks: [passage],
				words: [],
			},
		} : missing),
	);
	const audio = await readFile(resolve(__dirname, "../../../worker/tests/browser/playback.m4a"));
	await page.route(`${route}/sections/1/audio?*`, (request) =>
		request.fulfill(isVisible() ? { body: audio, contentType: "audio/mp4" } : missing),
	);
}

test("uploader reads before narration and loses text and active media when their session expires", async ({ page }) => {
	let inAccount = true;
	let ready = false;
	let publicJobRequests = 0;
	await page.route("**/api/v1/auth/session", (request) =>
		request.fulfill({ json: { user: inAccount ? creator : null, csrf: "csrf", nonce: "nonce" } }),
	);
	await mockFinishedBook(page, () => inAccount && ready);
	await page.route(`**/api/v1/uploads/${id}`, (request) =>
		request.fulfill({
			json: {
				id,
				source_id: sourceId,
				title,
				author,
				language: "en",
				format: "txt",
				visibility: "private",
				reading_ready: true,
				job_id: "uploaded-job",
			},
		}),
	);
	await page.route(`**/api/v1/uploads/${id}/reading`, (request) =>
		request.fulfill({ body: Buffer.from(epub), contentType: "application/epub+zip" }),
	);
	await page.route("**/api/v1/generation-jobs", (request) => {
		publicJobRequests++;
		return request.fulfill({ status: 400 });
	});
	await page.route("**/api/v1/generation-jobs/uploaded-job", (request) =>
		request.fulfill({
			json: {
				id: "uploaded-job",
				source_id: sourceId,
				state: ready ? "completed" : "running",
				stage: ready ? "completed" : "synthesis",
				mode: "standard",
			},
		}),
	);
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
	expect(page.url()).not.toContain(encodeURIComponent(title));
	expect(publicJobRequests).toBe(0);

	ready = true;
	await page.reload();
	await page.getByRole("button", { name: "Start Listening" }).click();
	await expect(page).toHaveURL(new RegExp(listenUrl));
	await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
	inAccount = false;
	await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
	await expect(page.getByText("Book not found")).toBeVisible();
	await expect(page.getByText(passage)).toHaveCount(0);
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
