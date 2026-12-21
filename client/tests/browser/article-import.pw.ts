import { readFile } from "node:fs/promises";
import { type Page, expect, test } from "@playwright/test";
import { strFromU8, unzipSync } from "fflate";
import type { ArticleCapture } from "../../lib/article-capture";

const id = "12345678-1234-4234-8234-000000000004";
const consent = "I have permission to process this article for personal use.";
const pasteLabel = "Paste an OpenShelf capture or article text";
const owner = { id: "article-owner", email: "owner@example.test", admin: true };
const timestamp = "2027-01-04T14:00:00.000Z";
const hostedArticle = "http://127.0.0.1:19477/synthetic-article";

async function mockLibrary(page: Page, account: () => typeof owner | null = () => owner) {
	const saved: ArticleCapture[] = [];
	let jobs = 0;
	let queued = false;
	const upload = () => ({
		id,
		source_id: `ownerupload:${id}`,
		title: saved[0]?.title,
		author: saved[0]?.author ?? "Unknown",
		format: "article",
		visibility: "private",
		language: saved[0]?.language,
		created_at: timestamp,
		reading_ready: false,
		job_id: queued ? "article-job" : null,
	});
	await page.route("**/api/v1/auth/session", (route) =>
		route.fulfill({
			json: { user: account(), csrf: "account-csrf", nonce: "" },
		}),
	);
	await page.route("**/api/v1/catalog**", (route) =>
		route.fulfill({
			json: { books: [], total: 0, limit: 20, page: 1, version: 1, generated_at: timestamp },
		}),
	);
	await page.route("**/api/v1/uploads?**", (route) =>
		route.fulfill({
			json: { uploads: saved.length ? [upload()] : [], next_offset: null },
		}),
	);
	await page.route("**/api/v1/uploads/articles", async (route) => {
		const request = route.request();
		expect(request.method()).toBe("POST");
		expect(request.headers()["content-type"]).toBe("application/json");
		expect(request.headers()["x-article-consent"]).toBe("yes");
		expect(request.headers()["x-csrf-token"]).toBe("account-csrf");
		expect(request.headers().authorization).toBeUndefined();
		const body = request.postDataJSON() as ArticleCapture;
		expect(body).not.toHaveProperty("visibility");
		expect(body).not.toHaveProperty("publish");
		saved.push(body);
		await route.fulfill({ status: 201, json: upload() });
	});
	await page.route("**/api/v1/generation-jobs", async (route) => {
		expect(route.request().postDataJSON()).toEqual({ source_id: `ownerupload:${id}` });
		jobs += 1;
		if (jobs === 1) {
			await route.fulfill({
				status: 429,
				json: { error: { code: "QUEUE_FULL", message: "Generation queue is full." } },
			});
		} else {
			queued = true;
			await route.fulfill({
				json: {
					id: "article-job",
					source_id: `ownerupload:${id}`,
					state: "queued",
					stage: "queued",
				},
			});
		}
	});
	await page.route("**/api/v1/generation-jobs/article-job", (route) =>
		route.fulfill({
			json: { id: "article-job", source_id: `ownerupload:${id}`, state: "queued", stage: "queued" },
		}),
	);
	await page.route(`**/api/v1/uploads/${id}`, (route) => route.fulfill({ json: upload() }));
	await page.goto("/");
	await page.getByRole("button", { name: "My books" }).click();
	await expect(page.getByRole("heading", { name: "My books" })).toBeVisible();
	return { saved, jobs: () => jobs };
}

test("bookmarklet captures only visible rendered article text and saves reviewed blocks privately", async ({
	page,
	context,
	baseURL,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	const { saved, jobs } = await mockLibrary(page);
	await page.getByRole("button", { name: "Import article" }).click();
	await page.getByText("Capture tools", { exact: true }).click();
	const bookmark = page.getByRole("link", { name: "Capture for OpenShelf" });
	await expect(bookmark).toBeVisible();
	const href = await bookmark.getAttribute("href");
	expect(href).toMatch(/^javascript:/);
	if (!href || !baseURL) throw new Error("Test requires the bookmarklet and web origin.");

	const extension = page.waitForEvent("download");
	await page.getByRole("button", { name: "Download capture extension" }).click();
	const zip = await extension;
	expect(zip.suggestedFilename()).toBe("openshelf-article-capture.zip");
	const files = unzipSync(await readFile(await zip.path()));
	const manifest = JSON.parse(strFromU8(files["manifest.json"]));
	expect(manifest.permissions).toEqual(["activeTab", "scripting", "clipboardWrite"]);
	expect(manifest).not.toHaveProperty("host_permissions");
	expect(manifest.action.default_popup).toBe("popup.html");
	expect(strFromU8(files["popup.html"])).toBe(
		await readFile("public/article-capture/popup.txt", "utf8"),
	);
	expect(Object.keys(files).sort()).toEqual([
		"capture.js",
		"manifest.json",
		"popup.html",
		"popup.js",
	]);
	expect(decodeURIComponent(href)).toContain(strFromU8(files["capture.js"]));

	const source = await context.newPage();
	await context.grantPermissions(["clipboard-read", "clipboard-write"], {
		origin: new URL(hostedArticle).origin,
	});
	await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: baseURL });
	const requested: string[] = [];
	source.on("request", (request) => requested.push(request.url()));
	await source.route(`${hostedArticle}**`, (route) =>
		route.fulfill({
			contentType: "text/html",
			body: `<!doctype html><title>Synthetic article</title><div id="mount"></div>
			<script>
				setTimeout(() => {
					document.getElementById('mount').innerHTML = \`
						<nav>Nav secret</nav>
						<article lang="en"><h1>Paper Models</h1><p class="byline">Morgan Lee</p>
							<p>Fold the <a href="https://example.test/secret-target">small <strong>model</strong></a> with care.</p>
							<p hidden>Hidden secret</p><p style="opacity:0">Invisible secret</p>
							<details><p>Closed secret</p></details>
							<input value="Input secret"><h2>Drying methods</h2>
							<ol start="3"><li>Use a tray<ul><li>Try a clean tray</li></ul></li><li>Let it rest</li></ol>
							<table><caption>Drying results</caption><thead><tr><th>Method</th><th>Time</th></tr></thead>
								<tbody><tr><td>Air</td><td>8.0 min</td></tr><tr><td>Warm</td><td></td></tr></tbody>
							</table><table><tr><th colspan="2">Merged secret</th></tr><tr><td>One</td><td>Two</td></tr></table>
							<p>Store the finished model somewhere flat.</p>
						</article>\`;
				}, 60);
			</script>`,
		}),
	);
	await source.goto(`${hostedArticle}?token=query-secret#hash-secret`);
	await expect(source.getByRole("heading", { name: "Paper Models" })).toBeVisible();
	await source.evaluate((bookmarklet) => {
		const anchor = document.createElement("a");
		anchor.textContent = "Run saved bookmarklet";
		anchor.href = bookmarklet;
		document.body.append(anchor);
	}, href);
	const copied = source.waitForEvent("dialog").then(async (dialog) => {
		const message = dialog.message();
		await dialog.dismiss();
		return message;
	});
	await source.getByRole("link", { name: "Run saved bookmarklet" }).click();
	expect(await copied).toContain("Capture copied. Add tables");
	const payload = await source.evaluate(() => navigator.clipboard.readText());
	expect(payload).toContain("OpenShelf article v1");
	expect(payload).not.toMatch(/secret|<a |<tr |<article/);
	await source.evaluate(() => {
		const chosen = document.querySelector("article > p:last-child");
		if (!chosen) throw new Error("Missing selection fixture");
		const range = document.createRange();
		range.selectNodeContents(chosen);
		const selection = document.getSelection();
		selection?.removeAllRanges();
		selection?.addRange(range);
	});
	// A bookmark activation does not move focus to a link in the document.
	// Evaluate the installed bookmarklet while preserving the selected range.
	const selectionCopied = source.waitForEvent("dialog").then(async (dialog) => {
		const message = dialog.message();
		await dialog.dismiss();
		return message;
	});
	await source.evaluate((bookmarklet) => {
		location.href = bookmarklet;
	}, href);
	expect(await selectionCopied).toContain("Capture copied.");
	const selected = await source.evaluate(() => navigator.clipboard.readText());
	expect(selected).toContain("Store the finished model somewhere flat.");
	expect(selected).not.toMatch(/Fold the|Drying results/);
	expect(requested).toEqual([`${hostedArticle}?token=query-secret`]);
	await source.close();

	await page.getByRole("textbox", { name: pasteLabel }).fill(payload);
	await page.getByRole("button", { name: "Review capture" }).click();
	await expect(page.getByRole("textbox", { name: "Article title" })).toHaveValue("Paper Models");
	await expect(page.getByRole("textbox", { name: "Byline (optional)" })).toHaveValue("Morgan Lee");
	await expect(page.getByRole("textbox", { name: "Source URL" })).toHaveValue(hostedArticle);
	await expect(page.getByText("Private · Only you")).toBeVisible();
	await expect(page.getByRole("radio", { name: "Public" })).toHaveCount(0);
	const form = page.getByRole("form", { name: "Import article" });
	const overflow = await form.evaluate((element) => element.scrollWidth > element.clientWidth);
	expect(overflow).toBe(false);
	const save = page.getByRole("button", { name: "Save privately and narrate" });
	await expect(save).toBeDisabled();
	await page.getByRole("checkbox", { name: consent }).check();
	await page.getByRole("textbox", { name: "Block 5 row 1, column 2" }).fill("9.0 min");
	await expect(save).toBeDisabled();
	await page.getByRole("checkbox", { name: consent }).check();
	await save.click();
	const card = page.getByTestId(`user-upload-${id}`);
	await expect(card.getByText("Paper Models")).toBeVisible();
	await expect(card.getByText(/generation queue is full/i)).toBeVisible();
	await card.getByRole("button", { name: "Try queueing again" }).click();
	await expect(card.getByText("Queued", { exact: true })).toBeVisible();
	expect(jobs()).toBe(2);
	expect(saved).toHaveLength(1);
	expect(saved[0].blocks.map(({ type }) => type)).toEqual([
		"paragraph",
		"heading",
		"list",
		"caption",
		"table",
		"paragraph",
	]);
	expect(saved[0].blocks[0]).toMatchObject({
		text: "Fold the small model with care.",
		linked_chars: "11",
	});
	expect(saved[0].blocks[2]).toMatchObject({
		items: ["3. Use a tray", "Try a clean tray", "4. Let it rest"],
	});
	expect(saved[0].blocks[4]).toMatchObject({
		columns: ["Method", "Time"],
		rows: [
			["Air", "9.0 min"],
			["Warm", ""],
		],
	});
});

test("manual paste builds a rectangular table and clears the draft when the account signs out", async ({
	page,
}) => {
	let account: typeof owner | null = owner;
	const { saved } = await mockLibrary(page, () => account);
	await page.getByRole("button", { name: "Import article" }).click();
	const input = page.getByRole("textbox", { name: pasteLabel });
	const review = page.getByRole("button", { name: "Review capture" });
	await input.fill("https://example.test/article");
	await review.click();
	await expect(page.getByRole("alert")).toContainText("A link alone cannot supply article text");
	await input.fill("One paragraph begins here.\n\nA second paragraph follows.");
	await review.click();
	await page.getByRole("textbox", { name: "Article title" }).fill("Test article");
	await page
		.getByRole("textbox", { name: "Source URL" })
		.fill("https://example.test/article?session=redact#anchor");
	await page.getByRole("button", { name: "Remove URL query and fragment" }).click();
	await expect(page.getByRole("textbox", { name: "Source URL" })).toHaveValue(
		"https://example.test/article",
	);
	await page.getByText("Add a table from text", { exact: true }).click();
	await page.getByLabel("Cell separator").selectOption("|");
	await page.getByRole("textbox", { name: "Table text" }).fill("Tool|Result\nBrush\nComb|");
	await page.getByRole("button", { name: "Add table", exact: true }).click();
	await expect(page.getByRole("alert")).toContainText("same number of cells");
	await page.getByRole("textbox", { name: "Table text" }).fill("Tool|Result\nBrush|Ready\nComb|");
	await page.getByRole("button", { name: "Add table", exact: true }).click();
	await expect(page.getByRole("textbox", { name: "Block 3 row 2, column 2" })).toHaveValue("");
	await page.getByRole("button", { name: "Move block 3 up" }).click();
	await expect(page.getByRole("textbox", { name: "Block 2 column 1 header" })).toHaveValue("Tool");

	account = null;
	await page.evaluate(() => window.dispatchEvent(new Event("focus")));
	await expect(page.getByRole("form", { name: "Import article" })).toHaveCount(0);
	await expect(page.getByText("A second paragraph follows.")).toHaveCount(0);
	expect(saved).toHaveLength(0);
});

test("ordinary accounts cannot open the article import form", async ({ page }) => {
	await mockLibrary(page, () => ({ ...owner, admin: false }));
	await expect(page.getByRole("button", { name: "Import article" })).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Import document" })).toBeVisible();
});
