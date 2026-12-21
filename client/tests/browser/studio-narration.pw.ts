import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";

const origin = "http://127.0.0.1:31941";

async function openStudio(page: Page, jobs: () => object) {
	const assets = join(
		__dirname,
		"../../../pipeline/src/openshelf/pipeline/monitor",
	);
	for (const name of ["index.html", "dashboard.js", "dashboard.css"]) {
		await page.route(`${origin}/${name}`, (route) =>
			route.fulfill({ path: join(assets, name) }),
		);
	}
	await page.route(`${origin}/api/status`, (route) =>
		route.fulfill({
			json: { consumer: { running: true, pid: 123 }, log: "", ...jobs() },
		}),
	);
	await page.goto(`${origin}/index.html`);
}

test("Studio labels active and recent narrators without guessing an English voice", async ({
	page,
}) => {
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
	await openStudio(page, () => ({ active, recent }));
	await expect(page.locator("#active .book-meta span:first-child")).toHaveText(
		cases.map((c) => c.label),
	);
	await expect(page.locator("#recent .history-title small")).toHaveText(
		cases.map((c) => `Author · ${c.label}`),
	);
});

test("Studio pauses an active local job, resumes generation and offers explicit quit", async ({
	page,
}) => {
	const book = {
		id: "one",
		title: "Fixture book",
		author: "Author",
		source_id: "gutenberg:42",
		mode: "standard",
		attempts: 1,
		age: "20m",
		heartbeat_age: "8s",
	};
	let paused = false;
	const actions: string[] = [];
	for (const action of ["pause", "resume"]) {
		await page.route(`${origin}/api/consumer/${action}`, (route) => {
			actions.push(action);
			paused = action === "pause";
			return route.fulfill({ json: { ok: true } });
		});
	}
	await page.route(`${origin}/api/close`, (route) => {
		actions.push("quit");
		return route.fulfill({ json: { ok: true } });
	});
	await openStudio(page, () => ({
		desktop: true,
		consumer: paused
			? { running: false, pid: null, state: "paused" }
			: { running: true, pid: 123, state: "running" },
		active: [
			{
				...book,
				...(paused
					? { state: "queued", stage: "resuming", status: "Waiting to resume" }
					: { state: "running", stage: "synthesis", status: "Working" }),
			},
		],
		recent: [],
	}));
	await page.getByRole("button", { name: "Pause generation" }).click();
	await expect(page.locator("#consumer-state")).toHaveText("Paused");
	await expect(page.locator("#active .badge")).toHaveText("WAITING TO RESUME");
	await expect(page.locator("#active .book-meta")).toContainText("Attempt 1");
	await page.getByRole("button", { name: "Resume generation" }).click();
	await expect(page.locator("#consumer-state")).toHaveText("Running");
	await page.getByRole("button", { name: "Quit Studio" }).click();
	const confirmation = page.getByRole("dialog");
	await expect(confirmation).toContainText(
		"pause local generation before quitting",
	);
	expect(actions).toEqual(["pause", "resume"]);
	await confirmation.getByRole("button", { name: "Quit Studio" }).click();
	await expect(
		page.getByText("Pausing local generation and quitting Studio…"),
	).toBeVisible();
	expect(actions).toEqual(["pause", "resume", "quit"]);
});

test("Studio describes lease recovery and exposes resume when the queue is unavailable", async ({
	page,
}) => {
	let queueError: string | undefined;
	await openStudio(page, () => ({
		desktop: true,
		queue_error: queueError,
		consumer: { running: false, pid: null, state: "paused" },
		active: [
			{
				id: "one",
				title: "Fixture book",
				author: "Author",
				source_id: "gutenberg:42",
				mode: "standard",
				state: "running",
				status: "Stuck · lease expired",
				attempts: 2,
				age: "20m",
				heartbeat_age: "8m",
			},
		],
		recent: [],
	}));
	await expect(page.locator("#active .stage-note")).toContainText(
		"A compatible consumer can reclaim this job and continue from saved work.",
	);
	queueError = "Could not reach the production queue API.";
	await page.getByRole("button", { name: "Refresh" }).click();
	await expect(page.getByRole("alert")).toHaveText(queueError);
	await expect(
		page.getByRole("button", { name: "Resume generation" }),
	).toBeEnabled();
	await expect(
		page.getByRole("button", { name: "Cancel", exact: true }),
	).toHaveCount(0);
});

test("Studio follows the selected generation across saves, stale data and history", async ({
	page,
}) => {
	const progress = {
		step: "synthesis",
		section: 3,
		sections: 13,
		completed: 2,
		chunks: 363,
		saved: 231,
		save_age: "2m",
	};
	const book = {
		id: "one",
		title: "紅樓夢",
		author: "曹雪芹",
		source_id: "gutenberg:24264",
		mode: "standard",
		state: "running",
		stage: "synthesis",
		status: "Working",
		attempts: 1,
		age: "20m",
		heartbeat_age: "8s",
		rendition: "qwen3-serena",
		lease_until: "2099-01-01T00:00:00Z",
		progress,
	};
	const account = {
		...book,
		id: "two",
		title: "Account document",
		source_id: "user-document",
		author: "Account upload",
	};
	let active: object[] = [book, account];
	let recent: object[] = [];
	await openStudio(page, () => ({ active, recent }));
	const dialog = page.getByRole("dialog");
	const refresh = dialog.getByRole("button", { name: "Refresh" });
	const buttons = page
		.locator("#active")
		.getByRole("button", { name: "View details" });
	await buttons.first().click();
	await expect(dialog).toContainText("Narrating and aligning");
	await expect(dialog).toContainText("2 of 13");
	await expect(dialog).toContainText("231 of 363 chunks saved");
	await expect(dialog).toContainText("2m ago");
	await expect(dialog).toContainText("8s ago");
	progress.saved++;
	await refresh.click();
	await expect(
		dialog.getByRole("progressbar", { name: "Body chunks saved" }),
	).toHaveAttribute("value", "232");
	active = [account, { ...book, progress: null }];
	await refresh.click();
	await expect(dialog).toContainText("Section counts are unavailable");
	await expect(dialog.getByRole("progressbar")).toHaveCount(0);
	active = [account];
	recent = [
		{ ...book, state: "failed", status: "Failed", error_code: "runtime_error" },
	];
	await refresh.click();
	await expect(dialog).toContainText("Generation failed");
	await expect(dialog).toContainText("runtime_error");
	await page.keyboard.press("Escape");
	await expect(
		page.locator("#recent").getByRole("button", { name: "View details" }),
	).toBeFocused();
	await page.setViewportSize({ width: 375, height: 655 });
	await buttons.first().click();
	await expect(dialog).toContainText("Account document");
	await expect(dialog).not.toContainText("Serena");
	await expect(dialog).not.toContainText("chunks saved");
	expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
		true,
	);
	await dialog.getByRole("button", { name: "Close" }).click();
	await expect(dialog).not.toBeVisible();
});
