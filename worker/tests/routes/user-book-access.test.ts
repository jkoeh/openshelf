import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import app from "../../src/index";
import { reconcilePublishedBooks, syncPublishedBook } from "../../src/utils/published-catalog";
import { seedSession } from "../session";

const rendition = "kokoro-af-heart";
const build = "0123456789abcdef";
const query = `?rendition=${rendition}&build=${build}`;
const audio = `/sections/1/audio${query}`;
const paths = ["", "/builds", "/cover", "/epub", `/sections/1${query}`, audio];
const root = "https://test.example/api/v1";

beforeAll(async () => {
	// Initialize the local R2 database outside the per-test storage snapshot.
	await env.R2_BUCKET.head("catalog.json");
});

async function document(visibility: "private" | "public") {
	const db = env.JOB_DB;
	const creator = await seedSession(db);
	const other = await seedSession(db, { admin: true });
	const id = crypto.randomUUID();
	const source = `ownerupload:${id}`;
	await db.batch([
		db
			.prepare(`INSERT INTO source_books(source_id,title,author,epub_url,author_slug,title_slug,updated_at)
			VALUES (?,'Diary','Writer','https://openshelf.invalid','user-book',?,'today')`)
			.bind(source, id),
		db
			.prepare(`INSERT INTO owner_uploads(id,source_id,format,sha256,byte_size,created_at,user_id,visibility)
			VALUES (?,?,'txt','test',20,'today',?,?)`)
			.bind(id, source, creator.id, visibility),
		db
			.prepare("INSERT INTO generation_starts(id,day,created_at) VALUES (?,'today','today')")
			.bind(id),
		db
			.prepare(`INSERT INTO generation_jobs(id,source_id,build_id,start_id,state,stage,author_slug,title_slug,created_at,updated_at)
			VALUES (?,?,?,?,'completed','completed','user-book',?,'today','today')`)
			.bind(id, source, build, id, id),
	]);
	const dir = `user-books/${id}`;
	const prefix = `${dir}/audio/${rendition}/builds/${build}`;
	const voice = { voice: "af_heart", engine: "kokoro", display: "Heart" };
	const section = {
		sequence: 1,
		section_type: "chapter",
		ordinal: 1,
		display_label: "One",
		display_title: "",
		filename: "section-01.m4a",
		duration_seconds: 6,
		word_count: 1,
	};
	await env.R2_BUCKET.put(
		`${dir}/manifest.json`,
		JSON.stringify({
			title: "Diary",
			author: "Writer",
			source: "local",
			renditions: { [rendition]: { ...voice, current_build: build, available_builds: [build] } },
		}),
	);
	await env.R2_BUCKET.put(
		`${prefix}/rendition-manifest.json`,
		JSON.stringify({
			...voice,
			version: 2,
			build,
			rendition,
			pipeline_version: "test",
			total_duration_seconds: 6,
			section_count: 1,
			sections: [section],
		}),
	);
	await env.R2_BUCKET.put(
		`${prefix}/section_data.json`,
		JSON.stringify({
			version: 2,
			build,
			rendition,
			sections: [{ ...section, heading: { words: [] }, chunks: [{ text: "Secret", words: [] }] }],
		}),
	);
	await env.R2_BUCKET.put(`${dir}/cover.jpg`, "cover");
	await env.R2_BUCKET.put(`${dir}/book.epub`, "annotated");
	await env.R2_BUCKET.put(`${prefix}/section-01.m4a`, "abcdef");
	const request = (path: string, cookie = "", method = "GET", author = "user-book") =>
		app.request(
			`${root}/books/${author}/${id}${path}`,
			{
				method,
				headers: { Cookie: cookie, ...(path === audio ? { Range: "bytes=1-3" } : {}) },
			},
			env,
		);
	return { creator, other, id, request };
}

describe("account publication access", () => {
	it("protects direct links, byte ranges, HEAD, alternate encodings and legacy controls", async () => {
		const { request, creator, other, id } = await document("private");
		for (const path of paths) {
			const response = await request(path, creator.cookie);
			expect(response.status, path).toBe(path === audio ? 206 : 200);
			expect(response.headers.get("Cache-Control"), path).toBe("private, no-store");
			if (path === audio) expect(await response.text()).toBe("bcd");
			else await response.arrayBuffer();
			for (const cookie of ["", other.cookie]) {
				expect((await request(path, cookie)).status, path).toBe(404);
				expect((await request(path, cookie, "HEAD")).status, path).toBe(404);
			}
		}
		expect((await request("/epub", "", "GET", "%75ser-book")).status).toBe(404);
		expect((await request("/management", other.cookie)).status).toBe(404);
		expect((await request("", other.cookie, "DELETE")).status).toBe(404);
		expect(await syncPublishedBook(env, "user-book", id)).toBe(false);
		await reconcilePublishedBooks(env);
		expect(
			await env.JOB_DB.prepare("SELECT 1 FROM published_books WHERE title_slug=?").bind(id).first(),
		).toBeNull();
		await env.JOB_DB.prepare("UPDATE auth_sessions SET revoked_at=1 WHERE user_id=?")
			.bind(creator.id)
			.run();
		expect((await request(audio, creator.cookie)).status).toBe(404);
	});
	it("requires completed publication even for public links and repairs a missed index write", async () => {
		const { request, creator, id } = await document("public");
		await env.JOB_DB.prepare("UPDATE generation_jobs SET state='running' WHERE id=?")
			.bind(id)
			.run();
		expect((await request("/epub", creator.cookie)).status).toBe(404);
		expect(await syncPublishedBook(env, "user-book", id)).toBe(false);
		await env.JOB_DB.prepare("UPDATE generation_jobs SET state='completed' WHERE id=?")
			.bind(id)
			.run();
		await reconcilePublishedBooks(env);
		const catalog = async () =>
			(await app.request(`${root}/catalog?q=Diary`, {}, env)).json<{ total: number }>();
		expect((await catalog()).total).toBe(1);
		for (const path of paths) {
			const result = await request(path);
			expect(result.status, path).toBe(path === audio ? 206 : 200);
			await result.arrayBuffer();
		}
		await env.JOB_DB.prepare("UPDATE owner_uploads SET visibility='private' WHERE id=?")
			.bind(id)
			.run();
		expect((await catalog()).total).toBe(0);
		expect((await request(audio)).status).toBe(404);
		await env.R2_BUCKET.delete(`user-books/${id}/manifest.json`);
		expect((await reconcilePublishedBooks(env)).removed).toBe(1);
		expect(
			await env.JOB_DB.prepare("SELECT state FROM generation_jobs WHERE id=?")
				.bind(id)
				.first("state"),
		).toBe("completed");
	});
});
