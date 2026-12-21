import { expect, test } from "@playwright/test";
import { zipSync, strToU8 } from "fflate";
import type { SourceBook } from "../../types";

const edition: SourceBook = {
  source_id: "gutenberg:11", title: "Alice's Adventures in Wonderland", author: "Lewis Carroll",
  state: "ready_to_generate", job_id: null, author_slug: null, title_slug: null,
};

const guestSession = { user: null, csrf: "guest-csrf", nonce: "guest-nonce" };
const adminSession = { user: { id: "admin", email: "johnkoeh@gmail.com", admin: true }, csrf: "account-csrf", nonce: "" };

async function mockCatalog(page: import("@playwright/test").Page, books: SourceBook[] = [edition]) {
  await page.route("**/api/v1/auth/session", route => route.fulfill({ json: guestSession }));
  await page.route("https://standardebooks.org/**", route => route.fulfill({ contentType: "application/xhtml+xml", body: "<html/>" }));
  await page.route("**/api/v1/catalog**", async (route) => route.fulfill({ json: {
    version: 2, generated_at: "2026-09-29", books: [], total: 0, page: 1, limit: 20,
  } }));
  const epub = zipSync(Object.fromEntries(Object.entries({
    "META-INF/container.xml": '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
    "book.opf": '<package><manifest><item id="one" href="one.xhtml"/></manifest><spine><itemref idref="one"/></spine></package>',
    "one.xhtml": '<html><body><h1>A reading adventure</h1><p>Tea and biscuits.</p></body></html>',
  }).map(([path, text]) => [path, strToU8(text)])));
  await page.route("**/api/v1/source-books/*/epub?inline=1", route => route.fulfill({ contentType: "application/epub+zip", body: Buffer.from(epub) }));
  await page.route("**/api/v1/source-books?*", async (route) => route.fulfill({ json: { books } }));
}

async function mockGoogleSignIn(page: import("@playwright/test").Page, account = adminSession) {
  let signedIn = false;
  await page.route("https://accounts.google.com/gsi/client", async (route) => route.fulfill({
    contentType: "application/javascript",
    body: `window.google={accounts:{id:{initialize:({callback,nonce})=>{if(nonce!=='guest-nonce')throw Error('Missing challenge');window.adminCallback=callback},renderButton:(element)=>{const button=document.createElement('button');button.textContent='Sign in with Google';button.onclick=()=>window.adminCallback({credential:'mock-google-token'});element.appendChild(button)},disableAutoSelect:()=>{}}}};`,
  }));
  await page.route("**/api/v1/auth/session", route => route.fulfill({ json: signedIn ? account : guestSession }));
  await page.route("**/api/v1/auth/google", async (route) => {
    expect(route.request().headers()["x-csrf-token"]).toBe(guestSession.csrf);
    expect(route.request().postDataJSON()).toEqual({ credential: "mock-google-token" });
    signedIn = true;
    await route.fulfill({ json: account });
  });
  await page.route("**/api/v1/auth/logout", async (route) => {
    expect(route.request().headers()["x-csrf-token"]).toBe(account.csrf);
    signedIn = false;
    await route.fulfill({ json: guestSession });
  });
  return { expire: () => { signedIn = false; } };
}

test("mobile visitor requests an audiobook without a token and opens it when ready", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let createCount = 0;
  let statusCount = 0;
  await mockCatalog(page);
  await page.route("**/api/v1/generation-jobs", async (route) => {
    expect(route.request().headers().authorization).toBeUndefined();
    expect(route.request().postDataJSON()).toEqual({ source_id: "gutenberg:11" });
    createCount++;
    await route.fulfill({ json: { id: "job-1", source_id: "gutenberg:11",
      state: "queued", stage: "queued", author_slug: null, title_slug: null,
      error_code: null, created_at: "2026-09-29", updated_at: "2026-09-29" } });
  });
  await page.route("**/api/v1/generation-jobs/job-1", async (route) => {
    expect(route.request().headers().authorization).toBeUndefined();
    statusCount++;
    await route.fulfill({ json: { id: "job-1", source_id: "gutenberg:11",
      state: "completed", stage: "completed", author_slug: "lewis-carroll", title_slug: "alice-g11",
      error_code: null, created_at: "2026-09-29", updated_at: "2026-09-29" } });
  });
  await page.route("**/api/v1/books/lewis-carroll/alice-g11**", async (route) => route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "Fixture stops at navigation" } } }));

  await page.goto("/");
  await page.getByRole("textbox", { name: "Search books" }).fill("alice");
  await expect(page.getByText(edition.title)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("catalog-mobile.png"), fullPage: true });
  await expect(page.getByText("No books found")).toHaveCount(0);
  await page.getByRole("button", { name: "Read now" }).click();
  await expect(page.getByText("Tea and biscuits.")).toBeVisible();
  await expect(page.getByText("Nestling · 0%")).toBeVisible();
  await expect(page.getByRole("button", { name: "Start Listening" })).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: "Start Listening" }).click();
  await expect(page).toHaveURL(/\/read\/lewis-carroll\/alice-g11/);
  expect(createCount).toBe(1);
  expect(statusCount).toBeGreaterThan(0);
});

test("failed audio still opens readable text without submitting another job", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockCatalog(page, [{ ...edition, source_id: "gutenberg:2554", title: "Crime and Punishment",
    state: "failed", job_state: "failed", job_id: "long-book-job", job_error_code: "BOOK_TOO_LONG" }]);
  const audioRequests: string[] = [];
  await page.route("**/api/v1/generation-jobs**", async (route) => {
    if (route.request().method() === "POST") audioRequests.push(route.request().url());
    await route.abort();
  });
  await page.route("**/api/v1/source-books/gutenberg%3A2554/epub", async (route) => route.fulfill({
    contentType: "application/epub+zip", headers: { "Content-Disposition": 'attachment; filename="crime-and-punishment.epub"' },
    body: "PK\u0003\u0004download-fixture",
  }));
  await page.goto("/");
  await page.getByRole("textbox", { name: "Search books" }).fill("crime");
  await expect(page.getByText(/Audio generation stopped under an earlier word limit/)).toBeVisible();
  await page.getByRole("button", { name: "Read now" }).click();
  await expect(page).toHaveURL(/\/source\//);
  await expect(page.getByText("Tea and biscuits.")).toBeVisible();
  expect(audioRequests).toEqual([]);

});

test("read now keeps text available when the audio queue is full", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockCatalog(page);
  await page.route("**/api/v1/generation-jobs", route => route.fulfill({ status: 429, json: {
    error: { code: "QUEUE_FULL", message: "The audio queue is full. Try again later." },
  } }));
  await page.goto("/");
  await page.getByRole("textbox", { name: "Search books" }).fill("alice");
  await expect(page.getByRole("button", { name: "Download EPUB" })).toHaveCount(0);
  await page.getByRole("button", { name: "Read now" }).click();
  await expect(page.getByText("Tea and biscuits.")).toBeVisible();
  await expect(page.getByText("The audio queue is full. Try again later.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Start Listening" })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("source-reader-mobile.png"), fullPage: true });
});

test("a full document queue keeps the private import available without uploading again", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockCatalog(page);
  await mockGoogleSignIn(page, {
    ...adminSession, user: { id: "creator", email: "reader@example.com", admin: false },
  });
  const upload = {
    id: "6876f817-fbf1-457f-95cc-38628239bfc4", source_id: "document:6876f817-fbf1-457f-95cc-38628239bfc4",
    title: "Private journal", author: "Reader", language: "en", format: "txt", visibility: "private",
    reading_ready: false, created_at: "2026-09-29", job_id: null,
  };
  const job = {
    id: "uploaded-job", source_id: upload.source_id, mode: "standard", state: "queued", stage: "queued",
    author_slug: null, title_slug: null, error_code: null, created_at: "2026-09-29", updated_at: "2026-09-29",
  };
  let uploads = 0;
  let starts = 0;
  await page.route("**/api/v1/uploads", async route => {
    expect(route.request().headers()["x-csrf-token"]).toBe(adminSession.csrf);
    expect(route.request().postData()).toContain('name="visibility"\r\n\r\nprivate');
    uploads++;
    await route.fulfill({ status: 201, json: upload });
  });
  await page.route("**/api/v1/uploads?*", route => route.fulfill({ json: { uploads: [upload], next_offset: null } }));
  await page.route(`**/api/v1/uploads/${upload.id}`, route => route.fulfill({ json: upload }));
  await page.route("**/api/v1/generation-jobs", route => {
    expect(route.request().postDataJSON()).toEqual({ source_id: upload.source_id });
    if (++starts === 1) return route.fulfill({ status: 429, json: { error: { code: "QUEUE_FULL" } } });
    return route.fulfill({ json: job });
  });
  await page.route(`**/api/v1/generation-jobs/${job.id}`, route => route.fulfill({ json: job }));

  await page.goto("/");
  await page.getByRole("button", { name: "Import document", exact: true }).click();
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await page.getByRole("button", { name: "Paste text", exact: true }).click();
  await page.getByLabel("Paste document text").fill("The garden still needs water.");
  await page.getByLabel("Book title").fill(upload.title);
  await page.getByLabel("Author", { exact: true }).fill(upload.author);
  await expect(page.getByRole("radio", { name: "Private" })).toBeChecked();
  await page.getByRole("checkbox", { name: /permission to process/ }).check();
  await page.getByRole("button", { name: "Create private book" }).click();
  const card = page.getByTestId(`user-upload-${upload.id}`);
  await expect(card.getByRole("alert")).toContainText("The generation queue is full");
  await card.getByRole("button", { name: "Try queueing again" }).click();
  await expect(card.getByText("Queued", { exact: true })).toBeVisible();
  expect(uploads).toBe(1);
  expect(starts).toBe(2);
});

test("Chinese Read now opens the cached edition when audio and upstream are unavailable", async ({ page }) => {
  const chinese: SourceBook = { ...edition, source_id: "wikisource:zh:1:10:1234567890abcdef", title: "古书", author: "古人", language: "zh", reading_cached: true };
  await mockCatalog(page, [chinese]);
  await page.route("https://zh.wikisource.org/**", route => route.abort());
  await page.route("**/api/v1/generation-jobs", route => route.fulfill({ status: 429, json: {
    error: { code: "QUEUE_FULL", message: "The audio queue is full. Try again later." },
  } }));
  const files = {
    "META-INF/container.xml": '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
    "book.opf": '<package><manifest><item id="one" href="one.xhtml"/></manifest><spine><itemref idref="one"/></spine></package>',
    "one.xhtml": '<html><body><h1>第一回</h1><p>天地玄黃，宇宙洪荒。</p></body></html>',
  };
  const bytes = zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)])));
  await page.route("**/api/v1/source-books/*/epub?inline=1", route => route.fulfill({ contentType: "application/epub+zip", body: Buffer.from(bytes) }));
  await page.goto("/");
  await page.getByRole("textbox", { name: "Search books" }).fill("古书");
  await expect(page.getByText("Wikisource · Chinese · 中文")).toBeVisible();
  await page.getByRole("button", { name: "Read now" }).click();
  await expect(page.getByText("天地玄黃，宇宙洪荒。")).toBeVisible();
  await expect(page.getByText("The audio queue is full. Try again later.")).toBeVisible();
});

for (const [stage, verb, percent] of [["download", "Gathering", 25], ["synthesis", "Hooting", 50]] as const) {
  test(`source reader shows ${percent}% for ${stage}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockCatalog(page, [{ ...edition, state: "running", job_state: "running", job_id: "in-progress" }]);
    await page.route("**/api/v1/generation-jobs/in-progress", route => route.fulfill({ json: {
      id: "in-progress", source_id: edition.source_id, mode: "standard", state: "running", stage,
      author_slug: null, title_slug: null, error_code: null, created_at: "2026-10-10", updated_at: "2026-10-10",
    } }));
    await page.goto("/");
    await page.getByRole("textbox", { name: "Search books" }).fill("alice");
    await page.getByRole("button", { name: "Read now" }).click();
    await expect(page.getByText(`${verb} · ${percent}%`)).toBeVisible();
    await expect(page.getByText("Tea and biscuits.")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`reader-${percent}.png`), fullPage: true });
  });
}

async function mockPublishedBook(page: import("@playwright/test").Page) {
  await mockCatalog(page, []);
  const account = await mockGoogleSignIn(page);
  const rendition = "kokoro-af-heart", build = "1234567890abcdef";
  const sections = [{ sequence: 1, section_type: "chapter", ordinal: 1, display_label: "I",
    display_title: "", filename: "section-01.m4a", duration_seconds: 100, word_count: 200 }];
  const entry = { voice: "af_heart", engine: "kokoro", display: "Heart", current_build: build,
    available_builds: [build], total_duration_seconds: 100, sections };
  const book = { title: "Pride and Prejudice", author: "Jane Austen", source: "gutenberg",
    renditions: { [rendition]: entry } };
  const root = "**/api/v1/books/jane-austen/pride-g1342";
  let deleted = false, deletes = 0;
  await page.route("**/api/v1/catalog**", route => route.fulfill({ json: {
    version: 2, generated_at: "2026-10-11", books: deleted ? [] : [{ title: book.title,
      author: book.author, source: book.source, author_slug: "jane-austen", title_slug: "pride-g1342",
      rendition, current_build: build, total_duration_seconds: 100, section_count: 1, has_cover: false }],
    total: deleted ? 0 : 1, page: 1, limit: 20,
  } }));
  await page.route(root, route => {
    if (route.request().method() === "DELETE") {
      expect(route.request().headers()["x-csrf-token"]).toBe(adminSession.csrf);
      deleted = true; deletes++;
      return route.fulfill({ json: { deleted: true } });
    }
    return route.fulfill({ json: book });
  });
  await page.route(root + "/management", route => {
    expect(route.request().headers()["x-csrf-token"]).toBeUndefined();
    return route.fulfill({ json: { source_id: "gutenberg:1342", active_job_id: null, deleting: false } });
  });
  await page.route(root + "/builds", route => route.fulfill({ json: { ...book, renditions: {
    [rendition]: { ...entry, builds: [{ build, rendition, voice: "af_heart", engine: "kokoro",
      pipeline_version: "2", is_current: true, uploaded_at: "2026-10-11T12:00:00Z",
      total_duration_seconds: 100, section_count: 1, sections }] },
  } } }));
  await page.route(root + "/cover", route => route.fulfill({ status: 404 }));
  return { getDeletes: () => deletes, expire: account.expire };
}

test("book owner sign-in persists across navigation and deletion needs explicit confirmation", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await mockPublishedBook(page);
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Delete book", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await page.getByText("Pride and Prejudice", { exact: true }).last().click();
  await expect(page).toHaveURL(/\/book\/jane-austen\/pride-g1342/);
  await expect(page.getByRole("button", { name: "Regenerate audio", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Delete book", exact: true }).click();
  await expect(page.getByText(/permanently removes all published audio/)).toBeVisible();
  expect(fixture.getDeletes()).toBe(0);
  await page.getByRole("button", { name: "Keep book" }).click();
  expect(fixture.getDeletes()).toBe(0);
  await page.getByRole("button", { name: "Delete book", exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath("book-delete-mobile.png"), fullPage: true });
  await page.getByRole("button", { name: "Confirm delete book" }).click();
  await expect(page).toHaveURL(/\/?refresh=/);
  await expect(page.getByText("No audiobooks published yet. Search for an edition to read now.")).toBeVisible();
  await expect(page.getByText("Pride and Prejudice", { exact: true }).last()).toBeHidden();
  expect(fixture.getDeletes()).toBe(1);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain("mock-google-token");
});

test("book owner can regenerate and cancel while existing audio stays playable", async ({ page }, testInfo) => {
  await mockPublishedBook(page);
  const job = { id: "book-job", source_id: "gutenberg:1342", mode: "standard", state: "queued",
    stage: "queued", author_slug: null, title_slug: null, error_code: null,
    created_at: "2026-10-11", updated_at: "2026-10-11" };
  let creates = 0;
  await page.route("**/api/v1/generation-jobs", route => {
    expect(route.request().headers()["x-csrf-token"]).toBe(adminSession.csrf);
    expect(route.request().postDataJSON()).toEqual({ source_id: "gutenberg:1342", regenerate: true });
    creates++;
    return route.fulfill({ json: job });
  });
  await page.route("**/api/v1/generation-jobs/book-job", route => route.fulfill({ json: job }));
  await page.route("**/api/v1/generation-jobs/book-job/cancel", route => {
    expect(route.request().headers()["x-csrf-token"]).toBe(adminSession.csrf);
    return route.fulfill({ json: { ...job, state: "canceled", stage: "canceled" } });
  });
  await page.goto("/book/jane-austen/pride-g1342");
  await expect(page.getByRole("button", { name: "Regenerate audio", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await page.getByRole("button", { name: "Regenerate audio", exact: true }).click();
  await expect(page.getByText("Regeneration queued · queued")).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete book", exact: true })).toBeDisabled();
  await expect(page.getByText("Start Listening", { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("book-regeneration-desktop.png"), fullPage: true });
  await page.getByRole("button", { name: "Cancel regeneration" }).click();
  await expect(page.getByText("Regeneration canceled.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete book", exact: true })).toBeEnabled();
  expect(creates).toBe(1);
});

test("book owner can retry interrupted deletion and must confirm paid regeneration", async ({ page }) => {
  const fixture = await mockPublishedBook(page);
  let attempts = 0, creates = 0;
  await page.route("**/api/v1/books/jane-austen/pride-g1342", route => {
    if (route.request().method() !== "DELETE") return route.fallback();
    attempts++;
    if (attempts === 1) return route.fulfill({ status: 503, json: {
      error: { code: "DELETE_INCOMPLETE", message: "Deletion did not finish. Retry Delete book to complete cleanup." },
    } });
    return route.fallback();
  });
  await page.route("**/api/v1/generation-jobs", route => {
    creates++;
    expect(route.request().postDataJSON()).toEqual({ source_id: "gutenberg:1342", mode: "expressive", regenerate: true });
    return route.fulfill({ status: 429, json: { error: { code: "LIMIT_REACHED", message: "Generation quota reached" } } });
  });
  await page.goto("/book/jane-austen/pride-g1342");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await page.getByRole("button", { name: "Regenerate expressive audio" }).click();
  await expect(page.getByText(/paid OpenAI direction/)).toBeVisible();
  expect(creates).toBe(0);
  await page.getByRole("button", { name: "Confirm expressive regeneration" }).click();
  await expect(page.getByText("Generation quota reached")).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Delete book", exact: true }).click();
  await page.getByRole("button", { name: "Confirm delete book" }).click();
  await expect(page.getByText(/Deletion did not finish/)).toBeVisible();
  expect(fixture.getDeletes()).toBe(0);
  await page.getByRole("button", { name: "Confirm delete book" }).click();
  await expect(page).toHaveURL(/\/?refresh=/);
  expect(fixture.getDeletes()).toBe(1);
});

test("book owner loses mutation controls when the session expires", async ({ page }) => {
  const account = await mockPublishedBook(page);
  await page.route("**/api/v1/generation-jobs", route => {
    account.expire();
    return route.fulfill({ status: 401, json: { error: { code: "UNAUTHORIZED", message: "Owner session expired" } } });
  });
  await page.goto("/book/jane-austen/pride-g1342");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await page.getByRole("button", { name: "Regenerate audio", exact: true }).click();
  await expect(page.getByText(/Owner session expired/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete book", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveText("Sign in");
});

test("desktop shows two edition cards and keeps failed jobs out of public retry", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const second = { ...edition, source_id: "gutenberg:12", title: "Another Edition" };
  await mockCatalog(page, [edition, second]);
  let createCount = 0;
  let retryCount = 0;
  await page.route("**/api/v1/generation-jobs", async (route) => {
    createCount++;
    await route.fulfill({ json: { id: "job-1", source_id: "gutenberg:11",
      state: "queued", stage: "queued", author_slug: null, title_slug: null,
      error_code: null, created_at: "2026-09-29", updated_at: "2026-09-29" } });
  });
  await page.route("**/api/v1/generation-jobs/job-1", async (route) => route.fulfill({ json: {
    id: "job-1", source_id: "gutenberg:11", state: "failed", stage: "failed",
    author_slug: null, title_slug: null, error_code: "RIGHTS_NOT_VERIFIED",
    created_at: "2026-09-29", updated_at: "2026-09-29",
  } }));
  await page.route("**/api/v1/generation-jobs/job-1/retry", async (route) => {
    retryCount++;
    await route.fulfill({ status: 403, json: { error: { code: "UNAUTHORIZED" } } });
  });

  await page.goto("/");
  await page.getByRole("textbox", { name: "Search books" }).fill("alice");
  await expect(page.getByText(edition.title)).toBeVisible();
  await expect(page.getByText(second.title)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("catalog-desktop.png"), fullPage: true });
  const first = await page.getByText(edition.title).boundingBox();
  const other = await page.getByText(second.title).boundingBox();
  expect(first).not.toBeNull();
  expect(other).not.toBeNull();
  expect(Math.abs(first!.y - other!.y)).toBeLessThan(40);
  await page.getByRole("button", { name: "Read now" }).first().click();
  await expect(page.getByText(/Audio creation stopped/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("button", { name: "Retry generation" })).toHaveCount(0);
  await expect(page.getByLabel("Owner token")).toHaveCount(0);
  expect(createCount).toBe(1);
  expect(retryCount).toBe(0);
});

test("tablet keeps edition cards within the viewport", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 820, height: 1180 });
  await mockCatalog(page, [edition, { ...edition, source_id: "gutenberg:12", title: "Another Edition" }]);
  await page.goto("/");
  await page.getByRole("textbox", { name: "Search books" }).fill("alice");
  await expect(page.getByText("Another Edition")).toBeVisible();
  const cards = await page.getByRole("button", { name: "Read now" }).all();
  const first = await cards[0].boundingBox();
  const second = await cards[1].boundingBox();
  expect(first).not.toBeNull();
  expect(second).not.toBeNull();
  expect(Math.abs(first!.y - second!.y)).toBeLessThan(40);
  expect(second!.x + second!.width).toBeLessThanOrEqual(820);
  await page.screenshot({ path: testInfo.outputPath("catalog-tablet.png"), fullPage: true });
});

test("mobile search presents two matching editions without overflow", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const consoleErrors: string[] = [];
  page.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text()); });
  await mockCatalog(page, [
    { ...edition, source_id: "gutenberg:2554", title: "Crime and Punishment", author: "Dostoyevsky, Fyodor" },
    { ...edition, source_id: "gutenberg:2760", title: "Celebrated Crimes (Complete)", author: "Dumas, Alexandre" },
  ]);
  await page.goto("/");
  await page.getByRole("textbox", { name: "Search books" }).fill("crime and pu");
  await expect(page.getByText("Celebrated Crimes (Complete)")).toBeVisible();
  const rightEdge = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(rightEdge).toBeLessThanOrEqual(390);
  await expect(page.getByRole("button", { name: "Read now" })).toHaveCount(2);
  await page.screenshot({ path: testInfo.outputPath("design-mobile.png"), fullPage: true });
  expect(consoleErrors).toEqual([]);
});

test("mobile owner sign-in unlocks cancellation without exposing a local key", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const queued = { id: "job-1", source_id: "gutenberg:11", state: "queued", stage: "queued",
    author_slug: null, title_slug: null, error_code: null, created_at: "2026-09-29", updated_at: "2026-09-29" };
  await mockCatalog(page, [{ ...edition, state: "queued", job_id: "job-1" }]);
  await mockGoogleSignIn(page);
  await page.route("**/api/v1/generation-jobs/job-1", async (route) => route.fulfill({ json: queued }));
  let canceled = false;
  await page.route("**/api/v1/generation-jobs/job-1/cancel", async (route) => {
    expect(route.request().headers()["x-csrf-token"]).toBe(adminSession.csrf);
    canceled = true;
    await route.fulfill({ json: { ...queued, state: "canceled", stage: "canceled" } });
  });
  await page.goto("/");
  await page.getByRole("textbox", { name: "Search books" }).fill("alice");
  await expect(page.getByText(edition.title)).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel generation" })).toHaveCount(0);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "OpenShelf account" });
  await expect(dialog).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("owner-sign-in-mobile.png"), fullPage: true });
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Cancel generation" })).toBeVisible();
  await page.getByRole("button", { name: "Cancel generation" }).click();
  await expect(page.getByText("Request canceled.")).toBeVisible();
  expect(canceled).toBe(true);
  await expect(page.getByLabel("Owner token")).toHaveCount(0);
  await page.getByRole("button", { name: "Account", exact: true }).click();
  await expect(dialog.getByText(/Signed in as johnkoeh@gmail.com/)).toBeVisible();
  await dialog.getByRole("button", { name: "Sign out" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveText("Sign in");
  await expect(page.getByRole("button", { name: "Generate expressive audio" })).toHaveCount(0);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain("mock-google-token");
});

test("owner modal fits narrow and short screens and restores keyboard focus", async ({ page }, testInfo) => {
  await mockCatalog(page);
  await mockGoogleSignIn(page);
  await page.goto("/");
  for (const viewport of [{ width: 320, height: 568 }, { width: 844, height: 390 }, { width: 1280, height: 900 }]) {
    await page.setViewportSize(viewport);
    const trigger = page.getByRole("button", { name: "Sign in", exact: true });
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "OpenShelf account" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Sign in with Google" })).toBeVisible();
    const card = await page.getByTestId("owner-modal-card").boundingBox();
    expect(card).not.toBeNull();
    expect(card!.x).toBeGreaterThanOrEqual(20);
    expect(card!.y).toBeGreaterThanOrEqual(20);
    expect(card!.x + card!.width).toBeLessThanOrEqual(viewport.width - 20);
    expect(card!.y + card!.height).toBeLessThanOrEqual(viewport.height - 20);
    await page.screenshot({ path: testInfo.outputPath(`owner-modal-${viewport.width}.png`), fullPage: true });
    for (let i = 0; i < 5; i++) {
      await page.keyboard.press("Tab");
      expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await trigger.click();
    await dialog.getByRole("button", { name: "Close account" }).click();
    await expect(dialog).toHaveCount(0);
    await trigger.click();
    await page.getByTestId("owner-modal-backdrop").click({ position: { x: 5, y: 5 } });
    await expect(dialog).toHaveCount(0);
  }
});

test("owner can retry after the Google script fails to load", async ({ page }) => {
  await mockCatalog(page);
  await mockGoogleSignIn(page);
  let scriptAttempts = 0;
  await page.route("https://accounts.google.com/gsi/client", async (route) => {
    scriptAttempts++;
    if (scriptAttempts === 1) await route.abort();
    else await route.fallback();
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "OpenShelf account" });
  await expect(dialog.getByRole("alert")).toContainText("Google sign-in could not load");
  await dialog.getByRole("button", { name: "Retry sign-in" }).click();
  await dialog.getByRole("button", { name: "Sign in with Google" }).click();
  await expect(dialog).toHaveCount(0);
  expect(scriptAttempts).toBe(2);
});

test("owner verification distinguishes access rejection from service failures", async ({ page }) => {
  await mockCatalog(page);
  await mockGoogleSignIn(page);
  let status = 401;
  await page.route("**/api/v1/auth/google", async (route) => {
    await route.fulfill({ status, json: { error: { code: "TEST_ERROR", message: "Fixture" } } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "OpenShelf account" });
  for (const [responseStatus, message] of [
    [401, "Google could not verify this sign-in"],
    [503, "Sign-in is temporarily unavailable"],
    [429, "Too many sign-in attempts"],
    [500, "Could not check your account"],
  ] as const) {
    status = responseStatus;
    await dialog.getByRole("button", { name: "Sign in with Google" }).click();
    await expect(dialog.getByRole("alert")).toContainText(message);
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveText("Sign in");
  }
});

test("owner sign-in times out and can recover without reopening the modal", async ({ page }) => {
  await mockCatalog(page);
  await mockGoogleSignIn(page);
  let releaseScript!: () => void;
  const heldScript = new Promise<void>((resolve) => { releaseScript = resolve; });
  let scriptAttempts = 0;
  await page.route("https://accounts.google.com/gsi/client", async (route) => {
    if (++scriptAttempts === 1) await heldScript;
    await route.fallback();
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "OpenShelf account" });
  try {
    await expect.poll(() => scriptAttempts).toBe(1);
    await expect(dialog.getByRole("alert")).toContainText("Google sign-in could not load", { timeout: 15_000 });
    await dialog.getByRole("button", { name: "Retry sign-in" }).click();
  } finally {
    releaseScript();
  }
  await expect(dialog.getByRole("button", { name: "Sign in with Google" })).toBeVisible();
});

test("mobile owner confirms an OpenAI-directed job before it is created", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockCatalog(page);
  await mockGoogleSignIn(page);
  let created = 0;
  const expressive = { id: "expressive-job", source_id: "gutenberg:11", mode: "expressive",
    state: "queued", stage: "queued", author_slug: null, title_slug: null,
    error_code: null, created_at: "2026-09-29", updated_at: "2026-09-29" };
  await page.route("**/api/v1/generation-jobs", async (route) => {
    expect(route.request().headers()["x-csrf-token"]).toBe(adminSession.csrf);
    expect(route.request().postDataJSON()).toEqual({
      source_id: "gutenberg:11", mode: "expressive", regenerate: false,
    });
    created++;
    await route.fulfill({ json: expressive });
  });
  await page.route("**/api/v1/generation-jobs/expressive-job", async (route) =>
    route.fulfill({ json: expressive }));
  await page.goto("/");
  await page.getByRole("textbox", { name: "Search books" }).fill("alice");
  await expect(page.getByRole("button", { name: "Generate expressive audio" })).toHaveCount(0);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await page.getByRole("button", { name: "Generate expressive audio" }).click();
  await expect(page.getByText(/uses OpenAI emotion direction/)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("expressive-confirm-mobile.png"), fullPage: true });
  expect(created).toBe(0);
  await page.getByRole("button", { name: "Start expressive job" }).click();
  await expect(page.getByText("Expressive generation queued")).toBeVisible();
  expect(created).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("owner can start expressive regeneration after standard completion reaches polling before search", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockCatalog(page, [{ ...edition, job_state: "queued", job_id: "standard-job" }]);
  await mockGoogleSignIn(page);
  await page.route("**/api/v1/generation-jobs/standard-job", async (route) =>
    route.fulfill({ json: {
      id: "standard-job", source_id: "gutenberg:11", mode: "standard", state: "completed",
      stage: "completed", author_slug: "lewis-carroll", title_slug: "alice-g11",
      error_code: null, created_at: "2026-09-29", updated_at: "2026-09-29",
    } }));
  let created = 0;
  await page.route("**/api/v1/generation-jobs", async (route) => {
    expect(route.request().headers()["x-csrf-token"]).toBe(adminSession.csrf);
    expect(route.request().postDataJSON()).toEqual({
      source_id: "gutenberg:11", mode: "expressive", regenerate: true,
    });
    created++;
    await route.fulfill({ json: {
      id: "expressive-job", source_id: "gutenberg:11", mode: "expressive",
      state: "queued", stage: "queued", author_slug: "lewis-carroll", title_slug: "alice-g11",
      error_code: null, created_at: "2026-09-29", updated_at: "2026-09-29",
    } });
  });
  await page.route("**/api/v1/generation-jobs/expressive-job", async (route) =>
    route.fulfill({ json: {
      id: "expressive-job", source_id: "gutenberg:11", mode: "expressive",
      state: "queued", stage: "queued", author_slug: "lewis-carroll", title_slug: "alice-g11",
      error_code: null, created_at: "2026-09-29", updated_at: "2026-09-29",
    } }));

  await page.goto("/");
  await page.getByRole("textbox", { name: "Search books" }).fill("alice");
  await expect(page.getByRole("button", { name: "Read now" })).toBeVisible();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await page.getByRole("button", { name: "Generate expressive audio" }).click();
  await page.getByRole("button", { name: "Start expressive job" }).click();
  await expect(page.getByText("Expressive generation queued")).toBeVisible();
  expect(created).toBe(1);
});

test("published audiobook remains playable while owner retries failed regeneration", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockCatalog(page, [{ ...edition, state: "available", job_state: "failed", job_id: "job-2",
    author_slug: "lewis-carroll", title_slug: "alice-g11" }]);
  await mockGoogleSignIn(page);
  await page.route("**/api/v1/generation-jobs/job-2/retry", async (route) => {
    expect(route.request().headers()["x-csrf-token"]).toBe(adminSession.csrf);
    await route.fulfill({ json: { id: "job-2", source_id: "gutenberg:11", state: "queued",
      stage: "queued", author_slug: "lewis-carroll", title_slug: "alice-g11",
      error_code: null, created_at: "2026-09-29", updated_at: "2026-09-29" } });
  });
  await page.route("**/api/v1/generation-jobs/job-2", async (route) => route.fulfill({ json: {
    id: "job-2", source_id: "gutenberg:11", state: "queued", stage: "queued",
    author_slug: "lewis-carroll", title_slug: "alice-g11", error_code: null,
    created_at: "2026-09-29", updated_at: "2026-09-29",
  } }));
  await page.goto("/");
  await page.getByRole("textbox", { name: "Search books" }).fill("alice");
  await expect(page.getByRole("button", { name: "Read now" })).toBeVisible();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await page.getByRole("button", { name: "Retry generation" }).click();
  await expect(page.getByText("Standard generation queued")).toBeVisible();
  await expect(page.getByRole("button", { name: "Read now" })).toBeVisible();
});
