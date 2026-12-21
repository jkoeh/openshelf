import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { reviewedPdfFixture } from "../fixtures/reviewed-pdf";

const id = "12345678-1234-4234-8234-000000000010";
const uploadRoute = `**/api/v1/uploads/${id}`;
const bookRoute = `**/api/v1/books/user-book/${id}`;
const build = "1234567890abcdef";

for (const language of ["en", "zh"] as const) {
	test(`reviewed ${language} PDF preserves reading format and timed word seeking`, async ({ page }) => {
		const { text, epub, chunks } = reviewedPdfFixture(language);
		const rendition = language === "zh" ? "qwen3-serena" : "kokoro-af-heart";
		const book = { id, title: "My reviewed PDF", author: "The author", language };
		const creator = { id: "pdf-creator", email: "creator@example.com", admin: false };
		const file = { body: Buffer.from(epub), contentType: "application/epub+zip" };
		await page.setViewportSize({ width: 375, height: 720 });
		await page.route("**/api/v1/auth/session", (route) => route.fulfill({ json: { user: creator, csrf: "csrf", nonce: "nonce" } }));
		await page.route(uploadRoute, (route) => route.fulfill({ json: {
			...book, source_id: `ownerupload:${id}`, format: "pdf", visibility: "private",
			reading_ready: true, job_id: "pdf-review-job",
		} }));
		await page.route(`${uploadRoute}/reading`, (route) => route.fulfill(file));
		await page.route("**/api/v1/generation-jobs/pdf-review-job", (route) => route.fulfill({ json: {
			id: "pdf-review-job", state: "completed", stage: "complete", mode: "standard",
		} }));
		const baseSection = {
			section_type: "chapter", ordinal: null, display_label: "", duration_seconds: 12, word_count: 50,
		};
		const sections = [
			{ ...baseSection, section_type: "opening_credits", sequence: 1, display_title: "Opening credits", filename: "section-01.m4a" },
			{ ...baseSection, sequence: 2, display_title: text.heading, filename: "section-02.m4a" },
			{ ...baseSection, sequence: 3, display_title: text.next, filename: "section-03.m4a" },
		];
		await page.route(bookRoute, (route) => route.fulfill({ json: {
			...book, source: "owner",
			renditions: {
				[rendition]: { voice: "reader", engine: "tts", display: "Standard", current_build: build,
					available_builds: [build], total_duration_seconds: 36, sections },
			},
		} }));
		await page.route(`${bookRoute}/epub`, (route) => route.fulfill(file));
		let useOriginalText = true;
		await page.route(`${bookRoute}/sections/2?*`, (route) => route.fulfill({ json: {
			...sections[1], heading: { display_label: "", display_title: text.heading, spoken_text: text.heading },
			chunks: useOriginalText ? chunks : ["Earlier narration."],
			words: [{ word: text.bold + text.wordRest, start: 2, end: 8, region: "body", chunk_idx: 1 }],
		} }));
		const audio = await readFile(resolve(__dirname, "../../../worker/tests/browser/playback.m4a"));
		await page.route(`${bookRoute}/sections/2/audio?*`, (route) => route.fulfill({ body: audio, contentType: "audio/mp4" }));

		await page.goto(`/source/${id}?upload=1`);
		await expect(page.getByRole("heading", { level: 1, name: text.heading })).toBeVisible();
		await expect(page.getByRole("heading", { level: 2, name: text.subheading })).toBeVisible();
		const bold = page.getByText(text.bold, { exact: true });
		const italic = page.getByText(text.mark, { exact: true });
		await expect(bold).toHaveCSS("font-weight", "700");
		await expect(italic).toHaveCSS("font-style", "italic");
		await expect(italic).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
		await expect(page.getByText(text.quote, { exact: true })).toBeVisible();
		await expect(page.getByRole("listitem")).toContainText(text.item);
		await expect(page.getByText(text.page, { exact: true })).toBeVisible();
		await expect(page.getByText(text.caption, { exact: true })).toBeVisible();
		await expect(page.getByRole("complementary")).toHaveText(text.sidebar);
		await expect(page.getByRole("note")).toHaveText(text.footnote);
		const table = page.getByRole("table", { name: language === "zh" ? "文件表格" : "Document table" });
		await expect(table.getByRole("columnheader")).toHaveText(text.column);
		await expect(table.getByRole("cell")).toHaveText(text.cell);
		await expect(table).toHaveAccessibleDescription(text.note);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
		await page.getByRole("button", { name: "Next section" }).click();
		await expect(page.getByRole("heading", { level: 1, name: text.next })).toBeVisible();
		await expect(page.getByText(text.last, { exact: true })).toBeVisible();

		await page.goto(`/read/user-book/${id}?section=2&rendition=${rendition}&build=${build}`);
		await expect(page.getByRole("heading", { level: 2, name: text.subheading })).toBeVisible();
		await expect(page.getByRole("note")).toHaveText(text.footnote);
		await expect(table).toHaveAccessibleDescription(text.note);
		await expect(bold).toHaveCSS("font-weight", "700");
		await expect(bold).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
		await bold.click();
		await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
		await expect(bold).toHaveCSS("background-color", "rgb(255, 213, 79)");
		await expect(page.getByText(text.wordRest, { exact: true })).toHaveCSS("background-color", "rgb(255, 213, 79)");
		await expect(italic).toHaveCSS("font-style", "italic");

		useOriginalText = false;
		await page.reload();
		await expect(page.getByText("Earlier narration.", { exact: true })).toBeVisible();
		await expect(table).toHaveCount(0);
	});
}
