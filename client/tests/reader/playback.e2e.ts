import { readFile } from "node:fs/promises";
import { URL } from "node:url";
import { chromium, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { afterAll, afterEach, beforeAll, beforeEach, inject, test } from "vitest";
import type { Manifest, ManifestSection, SectionResponse } from "../../types";

const book = "fixture-author/fixture-book";
const bookApi = `/api/v1/books/${book}`;
const rendition = "kokoro-af-heart";
const build = "1234567890abcdef";
const retiredBuild = "abcdef1234567890";
const passages = ["The story begins here.", "We cross the river.", "At last, we arrive."];
const audio = await readFile(new URL("../../../worker/tests/browser/playback.m4a", import.meta.url));

const chapters: ManifestSection[] = passages.map((passage, index) => ({
	sequence: index + 1,
	section_type: "chapter",
	ordinal: index + 1,
	display_label: `Chapter ${index + 1}`,
	display_title: "",
	filename: `section-0${index + 1}.m4a`,
	duration_seconds: 12,
	word_count: passage.split(" ").length,
}));

const manifest: Manifest = {
	author: "Fixture author",
	title: "Fixture book",
	source: "fixture",
	renditions: {
		[rendition]: {
			voice: "af_heart",
			engine: "kokoro",
			display: "Heart",
			current_build: build,
			available_builds: [build],
			total_duration_seconds: 36,
			sections: chapters,
		},
	},
};

type FixtureOptions = {
	longChapter?: boolean;
	chapterTwoStatus?: (attempt: number) => number | Promise<number>;
	chapterTwoAudioStatus?: (url: URL) => number;
	staleProgress?: boolean;
};

declare global {
	interface Window {
		readerAudio: HTMLAudioElement[];
		endedChapters: number[];
	}
}

let browser: Browser;
let context: BrowserContext;
let page: Page;
let pageErrors: string[];

beforeAll(async () => {
	browser = await chromium.launch({
		channel: process.env.PLAYWRIGHT_CHANNEL,
		headless: true,
	});
});

async function openDevice() {
	context = await browser.newContext({ baseURL: inject("readerBaseUrl"), serviceWorkers: "block" });
	page = await context.newPage();
	pageErrors = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));
	page.on("response", async (response) => {
		if (response.status() >= 400 && !new URL(response.url()).pathname.startsWith("/api/")) {
			const body = await response.text().catch(() => "");
			pageErrors.push(`${response.status()} ${response.url()}\n${body.slice(0, 1600)}`);
		}
	});
	// Observe the real detached audio elements. Playback and events use the native implementation.
	await page.addInitScript(() => {
		window.readerAudio = [];
		window.endedChapters = [];
		window.Audio = new Proxy(window.Audio, {
			construct(Audio, args) {
				const element: HTMLAudioElement = Reflect.construct(Audio, args);
				window.readerAudio.push(element);
				element.addEventListener("ended", () => {
					const sequence = /\/sections\/(\d+)\/audio/.exec(element.currentSrc)?.[1];
					if (sequence) window.endedChapters.push(Number(sequence));
				});
				return element;
			},
		});
	});
}

beforeEach(openDevice);

afterEach(async ({ task }) => {
	if (task.result?.state === "fail" && page && !page.isClosed()) {
		const text = await page.locator("body").innerText({ timeout: 1000 }).catch(() => "");
		console.error([...pageErrors, text.slice(0, 1200)].filter(Boolean).join("\n"));
	}
	await context?.close();
});
afterAll(async () => { await browser?.close(); });

async function setupBook(options: FixtureOptions = {}) {
	const requests = { manifest: 0, chapter: [] as number[], audio: [] as URL[] };
	const base = inject("readerBaseUrl");
	if (options.staleProgress) {
		await page.addInitScript(({ book, rendition, retiredBuild }) => {
			localStorage.setItem(`mmkv.default\\build-selection:${book}`, JSON.stringify({
				rendition, build: retiredBuild, updatedAt: "2020-01-01T00:00:00Z",
			}));
			localStorage.setItem(`mmkv.default\\progress:${book}/${rendition}/${retiredBuild}`, JSON.stringify({
				section: 3, audioTime: 11, updatedAt: "2020-01-01T00:00:00Z",
			}));
		}, { book, rendition, retiredBuild });
	}

	await context.route("**/*", async (route) => {
		const url = new URL(route.request().url());
		if (url.origin !== base) return route.abort("blockedbyclient");
		if (url.pathname === "/api/v1/auth/session") {
			return route.fulfill({ json: { user: null, csrf: "fixture", nonce: "fixture" } });
		}
		if (url.pathname === bookApi) {
			requests.manifest++;
			return route.fulfill({ json: manifest });
		}
		const match = /\/sections\/(\d+)(\/audio)?$/.exec(url.pathname);
		if (match && url.pathname.startsWith(`${bookApi}/`)) {
			const sequence = Number(match[1]);
			const chapter = chapters[sequence - 1];
			if (!chapter || url.searchParams.get("build") !== build || url.searchParams.get("rendition") !== rendition) {
				return route.fulfill({ status: 404 });
			}
			if (match[2]) {
				requests.audio.push(url);
				const failure = sequence === 2 ? options.chapterTwoAudioStatus?.(url) : undefined;
				if (failure && failure !== 200) return route.fulfill({ status: failure });
				const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? "");
				if (!range) return route.fulfill({ contentType: "audio/mp4", body: audio });
				const start = Number(range[1]);
				const end = Math.min(range[2] ? Number(range[2]) : audio.length - 1, audio.length - 1);
				return route.fulfill({
					status: 206,
					contentType: "audio/mp4",
					headers: { "Content-Range": `bytes ${start}-${end}/${audio.length}`, "Accept-Ranges": "bytes" },
					body: audio.subarray(start, end + 1),
				});
			}

			requests.chapter.push(sequence);
			const attempt = requests.chapter.filter((entry) => entry === sequence).length;
			const status = sequence === 2 ? await options.chapterTwoStatus?.(attempt) : undefined;
			if (status && status !== 200) return route.fulfill({ status });
			const data: SectionResponse = {
				...chapter,
				heading: { display_label: chapter.display_label, display_title: "", spoken_text: chapter.display_label },
				chunks: options.longChapter
					? Array.from({ length: 80 }, (_, i) => `${passages[sequence - 1]} Paragraph ${i}.`)
					: [passages[sequence - 1]],
				words: [],
			};
			return route.fulfill({ json: data });
		}
		if (url.pathname.startsWith("/api/")) return route.fulfill({ status: 404 });
		return route.continue();
	});
	return requests;
}

function chapterText(sequence: number) {
	return page.getByText(passages[sequence - 1], { exact: true });
}

async function audioTime(sequence: number) {
	return page.evaluate((sequence) => {
		const audio = window.readerAudio.find((element) =>
			!element.paused && !element.ended && element.currentSrc.includes(`/sections/${sequence}/audio?`),
		);
		return audio?.currentTime ?? 0;
	}, sequence);
}

async function expectPlaying(sequence: number) {
	await expect(chapterText(sequence)).toBeVisible();
	await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
	await expect.poll(() => audioTime(sequence)).toBeGreaterThan(0.1);
}

async function startReader() {
	await page.goto(`/read/${book}?rendition=${rendition}&build=${build}`, { timeout: 40_000 });
	await expect(chapterText(1)).toBeVisible();
	await page.getByRole("button", { name: "Play", exact: true }).click();
	await expectPlaying(1);
}

async function finishChapterOne() {
	await page.evaluate(() => {
		const element = window.readerAudio.find((audio) =>
			!audio.paused && audio.currentSrc.includes("/sections/1/audio?"),
		);
		if (!element) throw new Error("Chapter one has no active audio element");
		element.currentTime = element.duration - 0.15;
	});
	await expect.poll(() => page.evaluate(() => window.endedChapters)).toEqual([1]);
}

test("a cold reader autoplays the next chapter after a slow failing section response", async () => {
	let releaseResponse!: (status: number) => void;
	const slowResponse = new Promise<number>((resolve) => { releaseResponse = resolve; });
	const requests = await setupBook({
		chapterTwoStatus: (attempt) => attempt === 1 ? slowResponse : 200,
	});
	await startReader();
	try {
		await finishChapterOne();
		await expect.poll(() => requests.chapter).toEqual([1, 2]);
		await expect(chapterText(2)).toBeHidden();
		expect(requests.audio.map((url) => url.pathname)).not.toContain(`${bookApi}/sections/2/audio`);
	} finally {
		releaseResponse(503);
	}
	await expectPlaying(2);
	expect(requests.manifest).toBe(1);
	expect(requests.chapter).toEqual([1, 2, 2]);
	expect(requests.audio.map((url) => url.pathname)).not.toContain(`${bookApi}/sections/3/audio`);
});

test("retrying an unavailable next chapter resumes the pending handoff", async () => {
	let available = false;
	const requests = await setupBook({ chapterTwoStatus: () => available ? 200 : 503 });
	await startReader();
	await finishChapterOne();
	const retry = page.getByRole("button", { name: "Retry chapter", exact: true });
	await expect(retry).toBeVisible();
	await expect(chapterText(3)).toBeHidden();
	expect(requests.chapter).toEqual([1, 2, 2, 2]);
	available = true;
	await retry.click();
	await expectPlaying(2);
	expect(requests.chapter).toEqual([1, 2, 2, 2, 2]);
});

test("playback stays on the selected build after a stale chapter audio response", async () => {
	const requests = await setupBook({
		staleProgress: true,
		chapterTwoAudioStatus: (url) => url.searchParams.has("retry") ? 200 : 503,
	});
	await startReader();
	await finishChapterOne();
	await expectPlaying(2);
	const chapterTwo = requests.audio.filter((url) => url.pathname.endsWith("/sections/2/audio"));
	expect(chapterTwo[0].searchParams.has("retry")).toBe(false);
	expect(chapterTwo.some((url) => url.searchParams.has("retry"))).toBe(true);
	expect(chapterTwo.every((url) => url.searchParams.get("build") === build)).toBe(true);
	expect(requests.chapter).toEqual([1, 2]);
});

test("retrying an unavailable media source plays the still-selected chapter", async () => {
	let available = false;
	const requests = await setupBook({ chapterTwoAudioStatus: () => available ? 200 : 503 });
	await startReader();
	await finishChapterOne();
	const retry = page.getByRole("button", { name: "Retry audio", exact: true });
	await expect(retry).toBeVisible();
	await expect(chapterText(2)).toBeVisible();
	expect(requests.audio.filter((url) => url.pathname.endsWith("/sections/2/audio")).length).toBeGreaterThan(1);
	available = true;
	await retry.click();
	await expectPlaying(2);
	expect(requests.chapter).toEqual([1, 2]);
});

test("a fresh device can read or play from the signed-in pause point", async () => {
	type Position = { revision: number; section: number; audioTime: number; build: string; rendition: string };
	const writes: Position[] = [];
	async function signIn() {
		await setupBook();
		const user = { id: "test-reader", admin: false, email: "reader@example.invalid" };
		await page.route("**/auth/session", (route) => route.fulfill({ json: { user, csrf: "csrf", nonce: "" } }));
		await page.route("**/reading-progress?*", (route) => {
			const request = route.request();
			if (new URL(request.url()).searchParams.get("key") !== `book/${book}` ||
				request.headers()["x-csrf-token"] !== "csrf") return route.fulfill({ status: 403 });
			if (request.method() === "PUT") {
				const value = request.postDataJSON() as Position;
				if (value.revision !== writes.length) return route.fulfill({ status: 409 });
				writes.push({ ...value, revision: writes.length + 1 });
			}
			const progress = writes.at(-1);
			return route.fulfill({ json: { progress: progress ? { ...progress, updatedAt: new Date().toISOString() } : null } });
		});
	}

	await signIn();
	await page.goto(`/read/${book}?section=2&autoplay=1`);
	await expectPlaying(2);
	await page.evaluate(() => { window.readerAudio.find((audio) => !audio.paused)!.currentTime = 4; });
	await expect.poll(() => audioTime(2)).toBeGreaterThan(4);
	await page.getByRole("button", { name: "Pause", exact: true }).click();
	await expect.poll(() => writes.at(-1)?.audioTime).toBeGreaterThan(4);
	const saved = writes.at(-1)!;
	expect(saved).toMatchObject({ section: 2, rendition, build });
	await context.close();

	await openDevice();
	await signIn();
	await page.goto(`/book/${book}`);
	await page.getByRole("button", { name: "Continue reading" }).click({ timeout: 8000 });
	await expect(chapterText(2)).toBeVisible();
	await expect.poll(() => page.evaluate(() => window.readerAudio.find((a) => a.currentSrc)?.currentTime))
		.toBeCloseTo(saved.audioTime, 1);
	await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
	await page.goto(`/book/${book}`);
	await page.getByRole("button", { name: "Continue Listening" }).click({ timeout: 8000 });
	await expectPlaying(2);
	expect(await audioTime(2)).toBeGreaterThanOrEqual(saved.audioTime - 0.05);
	expect(page.url()).not.toMatch(/[?&](time|section)=/);
});

test("a direct reader restores scroll silently and ignores a retired build", async () => {
	const requests = await setupBook({ longChapter: true });
	const user = { id: "test-reader", admin: false, email: "reader@example.invalid" };
	await page.route("**/auth/session", (route) => route.fulfill({ json: { user, csrf: "csrf", nonce: "" } }));
	const progress = {
		section: 2, audioTime: 3, scroll: 0.5, rendition, build, revision: 1, updatedAt: new Date().toISOString(),
	};
	const writes: unknown[] = [];
	await page.route("**/reading-progress?*", (route) => {
		if (route.request().method() === "PUT") writes.push(route.request().postDataJSON());
		return route.fulfill({ json: { progress } });
	});
	await page.goto(`/read/${book}`);
	const paragraph = page.getByText(`${passages[1]} Paragraph 35.`);
	await expect.poll(() => paragraph.evaluate((element) => {
		for (let node = element.parentElement; node; node = node.parentElement) {
			if (node.scrollHeight > node.clientHeight && getComputedStyle(node).overflowY === "auto") {
				return node.scrollTop / (node.scrollHeight - node.clientHeight);
			}
		}
		return 0;
	})).toBeCloseTo(0.5, 2);
	await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
	progress.build = retiredBuild;
	progress.revision++;
	await page.reload();
	await expect(page.getByText(`${passages[0]} Paragraph 0.`)).toBeVisible();
	expect(requests.chapter).toEqual([2, 1]);
	expect(writes).toEqual([]);
});
