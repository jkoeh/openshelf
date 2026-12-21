import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Page, expect, test } from "@playwright/test";
import { strToU8, zipSync } from "fflate";
import {
	type Edition,
	api,
	apiBase,
	pcToken,
	startHarness,
} from "../../../worker/tests/browser/harness";

let harness: Awaited<ReturnType<typeof startHarness>>;
test.beforeAll(async () => {
	harness = await startHarness();
});
test.afterAll(async () => {
	await harness?.stop();
});

async function signedIn(page: Page, article = false) {
	const { cookie } = await harness.signIn(article);
	const [name, value] = cookie.split("=");
	await page.context().addCookies([
		{
			name,
			value,
			domain: "127.0.0.1",
			path: "/",
			secure: true,
			httpOnly: true,
			sameSite: "Lax",
		},
	]);
	await page.goto("/");
	await expect(page.getByRole("button", { name: "Account", exact: true })).toBeVisible();
	if (article) await page.getByRole("button", { name: "My books", exact: true }).click();
	await page
		.getByRole("button", {
			name: article ? "Import article" : "Import document",
			exact: true,
		})
		.click();
}

test("private article survives release, real EPUB conversion and playback", async ({ page }) => {
	const capture = {
		title: "Workshop measurements",
		author: "Fixture Writer",
		source_url: "https://unreachable.invalid/workshop",
		captured_at: "2026-06-01T00:00:00.000Z",
		language: "en",
		blocks: [
			{
				id: "p",
				type: "paragraph",
				text: "We measured the time needed for each task in the workshop.",
			},
			{
				id: "t",
				type: "table",
				columns: ["Task", "Time"],
				rows: [
					["Polishing", "8 minutes"],
					["Drying", "12 minutes"],
				],
			},
		],
	};
	await signedIn(page, true);
	await page
		.getByLabel("Paste an OpenShelf capture or article text")
		.fill("OpenShelf article v1\n" + JSON.stringify(capture));
	await page.getByRole("button", { name: "Review capture" }).click();
	await page.getByRole("checkbox", { name: /permission to process/i }).click();
	const saved = page.waitForResponse(
		(r) => r.url().endsWith("/api/v1/uploads/articles") && r.request().method() === "POST",
	);
	const queued = page.waitForResponse(
		(r) => r.url().endsWith("/api/v1/generation-jobs") && r.request().method() === "POST",
	);
	await page.getByRole("button", { name: "Save privately and narrate" }).click();
	const uploadResponse = await saved;
	expect(uploadResponse.status(), await uploadResponse.text()).toBe(201);
	const upload = await uploadResponse.json();
	expect(upload).toMatchObject({ format: "article", visibility: "private" });
	expect((await queued).ok()).toBe(true);
	expect(await harness.claim(false, true, true)).toBeNull();
	const first = await harness.claim(false, true, true, true);
	if (!first) throw new Error("Article was not queued");
	const original = (token: string) =>
		fetch(`${apiBase}/internal/uploads/${upload.id}`, {
			headers: { Authorization: `Bearer ${pcToken}`, "X-Lease-Token": token },
		});
	await api(
		`/internal/generation-jobs/${first.id}/release`,
		{ lease_token: first.lease_token },
		pcToken,
	);
	const resumed = await harness.claim(false, true, true, true);
	if (!resumed) throw new Error("No released job");
	expect(resumed).toMatchObject({
		id: first.id,
		build_id: first.build_id,
		attempts: 1,
		provenance: { article_version: 1, format: "article" },
	});
	expect((await original(first.lease_token)).status).toBe(404);
	const bytes = await (await original(resumed.lease_token)).arrayBuffer();
	const root = resolve(__dirname, "../../..");
	const localPython = join(
		root,
		".venv",
		process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
	);
	const folder = await mkdtemp(join(tmpdir(), "openshelf-article-"));
	try {
		const source = join(folder, "capture.json");
		const target = join(folder, "reading.epub");
		await writeFile(source, Buffer.from(bytes));
		const converter = spawnSync(
			existsSync(localPython) ? localPython : "python",
			["-m", "openshelf.pipeline.owner_documents", source, target],
			{
				cwd: root,
				timeout: 30000,
				windowsHide: true,
				env: {
					...process.env,
					PYTHONPATH: join(root, "pipeline/src"),
					PYTHON_DOTENV_DISABLED: "1",
				},
				input: JSON.stringify({
					format: "article",
					title: upload.title,
					author: upload.author,
					visibility: "private",
					language: "en",
					source_id: resumed.source_id,
					sha256: (resumed.provenance as { sha256?: string }).sha256,
				}),
			},
		);
		expect(converter.status, converter.error?.message || converter.stderr?.toString()).toBe(0);
		await harness.uploadReading(resumed, await readFile(target));
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
	await page.goto(`/source/${upload.id}?upload=1`);
	await expect(page.getByText("Polishing", { exact: true })).toBeVisible();
	await expect(page.getByText("12 minutes", { exact: true })).toBeVisible();
	await expect(page.getByText(/eight minutes/i).first()).toBeVisible();
	const outsider = await harness.signIn();
	const restricted = async (path: string) =>
		fetch(apiBase + path, { headers: { Cookie: outsider.cookie } });
	expect((await restricted(`/uploads/${upload.id}/reading`)).status).toBe(404);
	const published = await harness.publish(
		{
			source_id: resumed.source_id,
			title: upload.title,
			author: upload.author,
			language: "en",
			epub_url: "https://openshelf.invalid/fixture",
			labels: ["Workshop"],
			texts: ["Polishing takes eight minutes."],
		},
		resumed,
	);
	expect(
		(
			await restricted(
				`/books/user-book/${upload.id}/sections/1/audio?rendition=${published.rendition}&build=${published.build}`,
			)
		).status,
	).toBe(404);
	await page.goto(`/book/user-book/${upload.id}`);
	await page.getByText("Start Listening", { exact: true }).click();
	await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
});

async function submit(page: Page, shared = false) {
	const button = page.getByRole("button", {
		name: shared ? "Create & publish publicly" : "Create private book",
	});
	await expect(button).toBeDisabled();
	await page
		.getByRole("checkbox", {
			name: shared ? /distribution rights/i : /permission to process/i,
		})
		.click();
	const saved = page.waitForResponse(
		(response) =>
			response.url().endsWith("/api/v1/uploads") && response.request().method() === "POST",
	);
	const created = page.waitForResponse(
		(response) =>
			response.url().endsWith("/api/v1/generation-jobs") && response.request().method() === "POST",
	);
	await button.click();
	const uploadResponse = await saved;
	expect(uploadResponse.status(), await uploadResponse.text()).toBe(201);
	const upload = await uploadResponse.json();
	expect(upload.visibility).toBe(shared ? "public" : "private");
	const jobResponse = await created;
	expect(jobResponse.status(), await jobResponse.text()).toBe(200);
	const job = await jobResponse.json();
	expect(job.source_id).toBe(upload.source_id);
	const card = page.getByTestId(`user-upload-${upload.id}`);
	await expect(card).toContainText(/queued/i);
	return { card, job, upload };
}

for (const format of ["txt", "docx", "pdf"] as const) {
	test(`account imports ${format} and can cancel/retry before extraction fails`, async ({
		page,
	}) => {
		await signedIn(page);
		const bytes =
			format === "docx"
				? zipSync({
						"word/document.xml": strToU8(
							'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>File narration.</w:t></w:r></w:p></w:body></w:document>',
						),
					})
				: strToU8(
						format === "pdf"
							? "%PDF-1.4\nText-only fixture; extraction tested separately in Python."
							: "File narration.",
					);
		await page.getByLabel("Document file").setInputFiles({
			name: `document.${format}`,
			mimeType: "application/octet-stream",
			buffer: Buffer.from(bytes),
		});
		await expect(page.getByLabel("Book title")).toHaveValue("document");
		await page.getByLabel("Author", { exact: true }).fill("OpenShelf");
		const { card, job } = await submit(page);
		await card.getByText("Cancel generation", { exact: true }).click();
		await expect(card).toContainText(/canceled/i);
		await card.getByText("Retry generation", { exact: true }).click();
		await expect(card).toContainText(/queued/i);
		expect(await harness.claim(false, true)).toBeNull();
		const claimed = await harness.claim(false, true, true);
		expect(claimed?.id).toBe(job.id);
		const finished = await fetch(`${apiBase}/internal/generation-jobs/${job.id}/finish`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${pcToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				lease_token: claimed?.lease_token,
				success: false,
				error_code: "InvalidOwnerDocument",
			}),
		});
		expect(finished.status).toBe(200);
		await expect(card).toContainText(/extract|OCR/i, { timeout: 15000 });
	});
}

for (const shared of [false, true]) {
	test(`${shared ? "public" : "private"} Mandarin import, early reading and real audio`, async ({
		page,
		browser,
	}) => {
		await page.goto("/");
		await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
		await expect(page.getByLabel("Book title")).toHaveCount(0);
		await signedIn(page);
		const title = shared ? "Shared book" : "Personal book";
		await page.getByRole("button", { name: "Paste text", exact: true }).click();
		await page.getByLabel("Book title").fill(title);
		await page.getByLabel("Author", { exact: true }).fill("OpenShelf");
		await page.getByText("Mandarin", { exact: true }).click();
		const text = "你好，Hello 世界！";
		await page.getByLabel("Paste document text").fill(text);
		if (shared) {
			await page.getByRole("checkbox", { name: /permission to process/i }).click();
			await page.getByText("Public", { exact: true }).first().click();
		}
		const { card, job, upload } = await submit(page, shared);
		const id = upload.id;
		const claimed = await harness.claim(true, true, true);
		expect(claimed?.source_id).toBe(job.source_id);
		if (!claimed) throw new Error("Expected a claimed document job");
		const edition: Edition = {
			source_id: job.source_id,
			title,
			author: "OpenShelf",
			language: "zh",
			epub_url: "https://openshelf.invalid/document",
			labels: ["Text"],
			texts: [text],
		};
		await harness.uploadReading(
			claimed,
			zipSync({
				mimetype: strToU8("application/epub+zip"),
				"META-INF/container.xml": strToU8(
					'<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
				),
				"book.opf": strToU8(
					'<package><manifest><item id="text" href="text.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="text"/></spine></package>',
				),
				"text.xhtml": strToU8(`<html><body><p>${text}</p></body></html>`),
			}),
		);
		const read = card.getByText("Read now", { exact: true });
		await expect(read).toBeVisible({ timeout: 15000 });
		await read.click();
		await expect(page.getByText(text, { exact: true })).toBeVisible();
		expect((await fetch(`${apiBase}/uploads/${id}/reading`)).status).toBe(404);
		expect((await fetch(`${apiBase}/generation-jobs/${job.id}`)).status).toBe(404);
		const publication = await harness.publish(edition, claimed);
		const base = `/api/v1/books/user-book/${id}`;
		const audio = `${base}/sections/1/audio?rendition=${publication.rendition}&build=${publication.build}`;
		const other = await browser.newContext({
			baseURL: new URL(page.url()).origin,
		});
		try {
			const visitor = await other.newPage();
			await visitor.goto("/api/v1/health");
			const status = (url: string, range = false) =>
				visitor.evaluate(
					async ({ url, range }) => {
						const response = await fetch(url, {
							headers: range ? { Range: "bytes=0-15" } : {},
						});
						await response.arrayBuffer();
						return response.status;
					},
					{ url, range },
				);
			for (const signed of [false, true]) {
				if (signed) {
					const [name, value] = (await harness.signIn()).cookie.split("=");
					await other.addCookies([
						{
							name,
							value,
							domain: "127.0.0.1",
							path: "/",
							secure: true,
							httpOnly: true,
						},
					]);
					expect(
						await visitor.evaluate(
							async () => (await (await fetch("/api/v1/uploads")).json()).uploads,
						),
					).toEqual([]);
				}
				expect(await status(`${base}/epub`)).toBe(shared ? 200 : 404);
				expect(await status(audio, true)).toBe(shared ? 206 : 404);
				expect(await status(`/api/v1/uploads/${id}/reading`)).toBe(404);
				const catalog = await (
					await other.request.get("/api/v1/catalog", { params: { q: title } })
				).json();
				expect(catalog.total).toBe(shared ? 1 : 0);
			}
		} finally {
			await other.close();
		}
		await page.goto(`/book/user-book/${id}`);
		const media = page.waitForResponse((r) => r.url().includes("/sections/1/audio?") && r.ok());
		await page.getByText("Start Listening", { exact: true }).click();
		await expect(page.getByText(text, { exact: true })).toBeVisible();
		expect((await media).headers()["cache-control"]).toBe("private, no-store");
		await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
		await page.goto("/");
		await page.getByRole("button", { name: "Account", exact: true }).click();
		await page.getByRole("button", { name: "Sign out", exact: true }).click();
		await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
		expect(await page.evaluate(async (url) => (await fetch(url)).status, audio)).toBe(
			shared ? 200 : 404,
		);
	});
}
