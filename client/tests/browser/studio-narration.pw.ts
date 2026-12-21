import { join } from "node:path";
import { expect, test } from "@playwright/test";

test("Studio labels active and recent narrators without guessing an English voice", async ({
	page,
}) => {
	const assets = join(
		__dirname,
		"../../../pipeline/src/openshelf/pipeline/monitor",
	);
	const cases = [
		{ rendition: "qwen3-serena", label: "Qwen3 · Serena" },
		{ rendition: "kokoro-af-heart", label: "Kokoro · Heart" },
		{
			rendition: "chatterbox-af-heart",
			mode: "expressive",
			label: "Chatterbox · Expressive",
		},
		{ source_id: "user-document", rendition: null, label: "Standard" },
		{ label: "Standard" },
	];
	const active = cases.map(({ label, ...job }, i) => ({
		title: `Book ${i}`,
		author: "Author",
		source_id: `gutenberg:${i + 1}`,
		mode: "standard",
		state: "running",
		status: "Working",
		attempts: 1,
		heartbeat_age: "5s",
		...job,
	}));
	const recent = active.map((job) => ({
		...job,
		state: "completed",
		status: "Completed",
	}));
	const origin = "http://127.0.0.1:31941";
	for (const name of ["index.html", "dashboard.js", "dashboard.css"]) {
		await page.route(`${origin}/${name}`, (route) =>
			route.fulfill({ path: join(assets, name) }),
		);
	}
	await page.route(`${origin}/api/status`, (route) =>
		route.fulfill({
			json: { active, recent, consumer: { running: true, pid: 123 }, log: "" },
		}),
	);
	await page.goto(`${origin}/index.html`);
	await expect(page.locator("#active .book-meta span:first-child")).toHaveText(
		cases.map((c) => c.label),
	);
	await expect(page.locator("#recent .history-title small")).toHaveText(
		cases.map((c) => `Author · ${c.label}`),
	);
});
