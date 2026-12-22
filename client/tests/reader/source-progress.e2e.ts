import { chromium, expect, type Browser } from "@playwright/test";
import { strToU8, zipSync } from "fflate";
import { afterAll, beforeAll, inject, test } from "vitest";

const longSection = Array.from(
	{ length: 45 },
	(_, index) => `<p>Second section paragraph ${index + 1}. Tea and biscuits.</p>`,
).join("");
const epub = zipSync({
	"META-INF/container.xml": strToU8(
		'<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
	),
	"book.opf": strToU8(
		'<package><manifest><item id="one" href="one.xhtml"/><item id="two" href="two.xhtml"/></manifest><spine><itemref idref="one"/><itemref idref="two"/></spine></package>',
	),
	"one.xhtml": strToU8("<html><body><h1>First section</h1><p>Opening text.</p></body></html>"),
	"two.xhtml": strToU8(`<html><body><h1>Second section</h1>${longSection}</body></html>`),
});

let browser: Browser;
beforeAll(async () => {
	browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL, headless: true });
});
afterAll(async () => { await browser?.close(); });

test("source restores the saved spine section and scroll, then syncs reading actions", async () => {
	const baseURL = inject("readerBaseUrl");
	const page = await browser.newPage({
		baseURL,
		viewport: { width: 460, height: 720 },
		serviceWorkers: "block",
	});
	await page.route("**/*", (route) =>
		new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort("blockedbyclient"),
	);
	await page.route("**/api/v1/auth/session", (route) =>
		route.fulfill({ json: { user: { id: "reader", email: "reader@example.com", admin: false }, csrf: "reader-csrf", nonce: "" } }),
	);
	await page.route("**/api/v1/source-books/*/epub?inline=1", (route) =>
		route.fulfill({ contentType: "application/epub+zip", body: Buffer.from(epub) }),
	);
	const writes: { section: number; scroll: number }[] = [];
	let progress = {
		section: 99,
		scroll: 0.5,
		audioTime: 0,
		rendition: null,
		build: null,
		revision: 1,
		updatedAt: "2026-11-20T12:00:00.000Z",
	};
	await page.route("**/api/v1/reading-progress?*", (route) => {
		expect(new URL(route.request().url()).searchParams.get("key")).toBe("source/gutenberg:11");
		if (route.request().method() === "PUT") {
			const body = route.request().postDataJSON();
			expect(body).toMatchObject({ audioTime: 0, rendition: null, build: null, revision: progress.revision });
			writes.push(body);
			progress = { ...progress, ...body, revision: progress.revision + 1 };
		}
		return route.fulfill({ json: { progress } });
	});

	await page.goto("/source/gutenberg%3A11?indexed=0");
	const paragraph = page.getByText("Second section paragraph 20. Tea and biscuits.");
	await expect(paragraph).toBeAttached();
	await expect.poll(() => paragraph.evaluate((element) => {
		for (let parent = element.parentElement; parent; parent = parent.parentElement) {
			if (getComputedStyle(parent).overflowY === "auto" && parent.scrollHeight > parent.clientHeight) {
				return parent.scrollTop / (parent.scrollHeight - parent.clientHeight);
			}
		}
		return 0;
	})).toBeCloseTo(0.5, 2);
	expect(writes).toEqual([]);

	await page.mouse.move(200, 400);
	await page.mouse.wheel(0, 300);
	await expect.poll(() => writes.at(-1)?.scroll ?? 0, { timeout: 15_000 }).toBeGreaterThan(0.5);
	expect(writes.every((position) => position.section === 2 && position.scroll > 0.5)).toBe(true);

	await page.getByRole("button", { name: "Previous section" }).click();
	await expect(page.getByText("Opening text.")).toBeVisible();
	await expect.poll(() => writes.at(-1)).toMatchObject({ section: 1, scroll: 0 });
});
