import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import app from "../../src/index";
import { seedSession } from "../session";

const PC_TOKEN = "pc-upload-test-token-longer-than-twenty-four";
const OWNER_TOKEN = "owner-upload-test-token-longer-than-twenty-four";
const limiter = { limit: async () => ({ success: true }) } as RateLimit;
const bindings = {
	...env,
	PC_TOKEN,
	OWNER_TOKEN,
	AUTH_RATE_LIMITER: limiter,
};
const request = (path: string, init?: RequestInit) =>
	app.request(`https://test.example/api/v1${path}`, init, bindings);
const create = (headers?: HeadersInit, fields: Record<string, string> = {}) => {
	const form = new FormData();
	form.append("file", new Blob(["Text for narration."]), "original.txt");
	for (const [key, value] of Object.entries({
		title: "Same Title",
		author: "An Author",
		language: "en",
		format: "txt",
		rights: "yes",
		...fields,
	}))
		form.append(key, value);
	return request("/uploads", { method: "POST", headers, body: form });
};

type Upload = {
	id: string;
	source_id: string;
	visibility: string;
	reading_ready: boolean;
	job_id: string | null;
};
type Page = { uploads: Upload[]; next_offset: number | null };

describe("account uploads", () => {
	it("defaults to private, requires publication consent, and scopes entries and pages to their creator", async () => {
		const creator = await seedSession(env.JOB_DB);
		const other = await seedSession(env.JOB_DB, { admin: true });
		expect((await create()).status).toBe(401);
		expect((await create({ Cookie: creator.cookie, Origin: "https://test.example" })).status).toBe(
			401,
		);
		expect((await create(creator.headers, { visibility: "public" })).status).toBe(400);
		expect((await create(creator.headers, { rights: "no" })).status).toBe(400);
		expect((await create(creator.headers, { user_id: other.id })).status).toBe(400);
		const first = await create(creator.headers);
		expect(first.status).toBe(201);
		expect(first.headers.get("Cache-Control")).toBe("private, no-store");
		const draft = await first.json<Upload>();
		expect(draft).toMatchObject({ visibility: "private", reading_ready: false, job_id: null });
		const second = await create(creator.headers, { visibility: "public", publish: "yes" });
		expect(second.status).toBe(201);
		const shared = await second.json<Upload>();
		expect(shared.visibility).toBe("public");
		const third = await create(other.headers);
		expect(third.status).toBe(201);
		const foreign = await third.json<Upload>();

		const list = await request("/uploads?limit=1", { headers: creator.headers });
		expect(list.headers.get("Cache-Control")).toBe("private, no-store");
		const page = await list.json<Page>();
		expect(page.uploads).toHaveLength(1);
		expect(page.next_offset).toBe(1);
		const next = await (
			await request("/uploads?offset=1&limit=1", { headers: creator.headers })
		).json<Page>();
		expect(next.next_offset).toBeNull();
		expect(new Set([...page.uploads, ...next.uploads].map(({ id }) => id))).toEqual(
			new Set([draft.id, shared.id]),
		);
		expect((await request(`/uploads/${foreign.id}`, { headers: creator.headers })).status).toBe(
			404,
		);
		expect((await request(`/uploads/${draft.id}`, { headers: other.headers })).status).toBe(404);
		expect((await request(`/uploads/${draft.id}`)).status).toBe(404);
		const detail = await request(`/uploads/${draft.id}`, { headers: creator.headers });
		expect(await detail.json()).toEqual(draft);

		const legacy = await request("/admin/uploads", {
			headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
		});
		expect(await legacy.json()).toEqual({ uploads: [] });
		const source = await env.JOB_DB.prepare("SELECT provenance FROM source_books WHERE source_id=?")
			.bind(draft.source_id)
			.first<{ provenance: string }>();
		expect(JSON.parse(source?.provenance ?? "{}")).toMatchObject({
			upload_id: draft.id,
			user_upload: true,
			visibility: "private",
			rights_acknowledged: true,
			public_publication_acknowledged: false,
		});
	});

	it("limits concurrent writes per account without leaving indexed sources or originals", async () => {
		const creator = await seedSession(env.JOB_DB);
		const other = await seedSession(env.JOB_DB);
		for (let i = 0; i < 9; i++) expect((await create(creator.headers)).status).toBe(201);
		const pair = await Promise.all([create(creator.headers), create(creator.headers)]);
		expect(pair.map((response) => response.status).sort()).toEqual([201, 429]);
		expect((await create(other.headers)).status).toBe(201);
		expect(
			await env.JOB_DB.prepare("SELECT COUNT(*) AS count FROM source_books").first("count"),
		).toBe(11);
		expect((await env.R2_BUCKET.list({ prefix: "owner-uploads/" })).objects).toHaveLength(11);
	});

	it("enforces stored bytes and streamed multipart size independently of the daily count", async () => {
		const creator = await seedSession(env.JOB_DB);
		const response = await create(creator.headers);
		expect(response.status).toBe(201);
		const upload = await response.json<Upload>();
		await env.JOB_DB.prepare("UPDATE owner_uploads SET byte_size=? WHERE id=?")
			.bind(256 * 1024 * 1024 - 1, upload.id)
			.run();
		expect((await create(creator.headers)).status).toBe(429);

		const boundary = "openshelf-upload-test";
		let chunks = 0;
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(
					new TextEncoder().encode(
						`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="book.txt"\r\n\r\n`,
					),
				);
			},
			pull(controller) {
				if (chunks++ < 17) controller.enqueue(new Uint8Array(1024 * 1024));
				else controller.close();
			},
		});
		const oversized = await request("/uploads", {
			method: "POST",
			headers: { ...creator.headers, "Content-Type": `multipart/form-data; boundary=${boundary}` },
			body,
		});
		expect(oversized.status, await oversized.text()).toBe(413);
		expect((await env.R2_BUCKET.list({ prefix: "owner-uploads/" })).objects).toHaveLength(1);
	});

	it("uses only the matching live processor lease and keeps early reading available after cancellation", async () => {
		const creator = await seedSession(env.JOB_DB);
		const other = await seedSession(env.JOB_DB, { admin: true });
		const doc = await (await create(creator.headers)).json<Upload>();
		const processing = `/internal/uploads/${doc.id}`;
		const reading = `/uploads/${doc.id}/reading`;
		const pcHeaders = { Authorization: `Bearer ${PC_TOKEN}` };
		const lease = crypto.randomUUID();
		const leasedHeaders = { ...pcHeaders, "X-Lease-Token": lease };
		const zip = Uint8Array.of(80, 75, 3, 4, 5);
		const save = (headers: HeadersInit, bytes = zip) =>
			request(`${processing}/reading`, {
				method: "PUT",
				body: bytes,
				headers: { ...headers, "Content-Type": "application/epub+zip" },
			});
		expect((await request(processing, { headers: pcHeaders })).status).toBe(404);
		expect((await save(leasedHeaders)).status).toBe(404);
		expect((await request(reading, { headers: creator.headers })).status).toBe(404);

		const now = new Date().toISOString();
		const expiry = new Date(Date.now() + 60_000).toISOString();
		const jobId = crypto.randomUUID();
		await env.JOB_DB.batch([
			env.JOB_DB.prepare("INSERT INTO generation_starts(id,day,created_at) VALUES(?,?,?)").bind(
				jobId,
				now.slice(0, 10),
				now,
			),
			env.JOB_DB.prepare(`INSERT INTO generation_jobs
				(id,source_id,build_id,start_id,state,stage,attempts,lease_token,lease_until,created_at,updated_at)
				VALUES (?,?,'1234567890abcdef',?,'running','download',1,?,?,?,?)`).bind(
				jobId,
				doc.source_id,
				jobId,
				lease,
				expiry,
				now,
				now,
			),
		]);
		const raw = await request(processing, { headers: leasedHeaders });
		expect(raw.status).toBe(200);
		expect(await raw.text()).toBe("Text for narration.");
		expect(
			(
				await request(processing, {
					headers: { ...pcHeaders, "X-Lease-Token": crypto.randomUUID() },
				})
			).status,
		).toBe(404);
		expect((await save(pcHeaders)).status).toBe(404);
		expect((await save(leasedHeaders, Uint8Array.of(1, 2, 3, 4))).status).toBe(400);
		const interrupted = await app.request(
			`https://test.example/api/v1${processing}/reading`,
			{
				method: "PUT",
				headers: { ...leasedHeaders, "Content-Type": "application/epub+zip" },
				body: zip,
			},
			{
				...bindings,
				R2_BUCKET: {
					put: async (...args: Parameters<R2Bucket["put"]>) => {
						const object = await env.R2_BUCKET.put(...args);
						await env.JOB_DB.prepare("UPDATE generation_jobs SET lease_until=? WHERE id=?")
							.bind(now, jobId)
							.run();
						return object;
					},
				} as R2Bucket,
			},
		);
		expect(interrupted.status).toBe(409);
		expect((await request(reading, { headers: creator.headers })).status).toBe(404);
		leasedHeaders["X-Lease-Token"] = crypto.randomUUID();
		await env.JOB_DB.prepare("UPDATE generation_jobs SET lease_until=?,lease_token=? WHERE id=?")
			.bind(expiry, leasedHeaders["X-Lease-Token"], jobId)
			.run();
		expect((await save(leasedHeaders)).status).toBe(200);
		expect((await save(leasedHeaders)).status).toBe(200);
		expect((await save(leasedHeaders, Uint8Array.of(80, 75, 3, 4, 6))).status).toBe(409);

		await env.JOB_DB.prepare("UPDATE generation_jobs SET state='canceled' WHERE id=?")
			.bind(jobId)
			.run();
		expect((await save(leasedHeaders)).status).toBe(404);
		expect((await request(processing, { headers: leasedHeaders })).status).toBe(404);
		expect((await request(reading)).status).toBe(404);
		expect((await request(reading, { headers: other.headers })).status).toBe(404);
		expect((await request(reading, { method: "HEAD", headers: other.headers })).status).toBe(404);
		const ready = await request(reading, { headers: creator.headers });
		expect(ready.status).toBe(200);
		expect(ready.headers.get("Cache-Control")).toBe("private, no-store");
		expect(new Uint8Array(await ready.arrayBuffer())).toEqual(zip);
		const list = await request("/uploads", { headers: creator.headers });
		expect((await list.json<Page>()).uploads[0]).toMatchObject({
			reading_ready: true,
			job_id: jobId,
		});
	});

	it("describes the multipart and binary routes in OpenAPI", async () => {
		const response = await request("/openapi.json");
		expect(response.status).toBe(200);
		const schema = await response.json<{ paths: Record<string, object> }>();
		expect(schema.paths["/api/v1/uploads"]).toMatchObject({
			post: { requestBody: { content: { "multipart/form-data": { schema: { type: "object" } } } } },
		});
		expect(schema.paths["/api/v1/internal/uploads/{id}/reading"]).toHaveProperty("put");
	});
});
