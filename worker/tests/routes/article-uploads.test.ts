import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import captures from "../../../plans/fixtures/article-captures.json";
import app from "../../src/index";
import { MAX_ARTICLE_BYTES } from "../../src/schemas/article";
import { seedSession } from "../session";

const bindings = {
	...env,
	AUTH_RATE_LIMITER: { limit: async () => ({ success: true }) } as RateLimit,
};
const request = (path: string, init?: RequestInit) =>
	app.request(`https://test.example/api/v1${path}`, init, bindings);
const capture = {
	title: "Synthetic Article",
	language: "en",
	source_url: "https://article.example/story?ref=reviewed#table",
	captured_at: "2026-12-21T04:05:06+08:00",
	blocks: [
		{ id: "h_1", type: "heading", text: "Observations" },
		{ id: "p_1", type: "paragraph", text: "3 < 5 and 兩項比較.", linked_chars: "0" },
		{
			id: "t_1",
			type: "table",
			columns: ["Item", "Value"],
			rows: [
				["A", ""],
				["B", "5"],
			],
		},
	],
};
const article = (headers: Record<string, string>, body: BodyInit = JSON.stringify(capture)) =>
	request("/uploads/articles", {
		method: "POST",
		headers: { "Content-Type": "application/json", "X-Article-Consent": "yes", ...headers },
		body,
	});

type SavedArticle = { id: string; source_id: string; format: string; visibility: string };

describe("article uploads", () => {
	it.each(captures)("applies the shared capture contract for $name", async ({ body, valid }) => {
		const { headers } = await seedSession(env.JOB_DB, { admin: true });
		const response = await article(headers, body);
		expect(response.status, await response.text()).toBe(valid ? 201 : 400);
	});

	it("requires a live owner session, same-origin CSRF and explicit consent before parsing", async () => {
		const owner = await seedSession(env.JOB_DB, { admin: true });
		const reader = await seedSession(env.JOB_DB);
		const origin = owner.headers.Origin;
		const headers: Record<string, string>[] = [
			{},
			reader.headers,
			{ Origin: origin, Authorization: `Bearer ${env.OWNER_TOKEN}` },
			{ Origin: origin, Authorization: `Bearer ${env.PC_TOKEN}` },
			{ Cookie: owner.cookie },
			{ Origin: origin, Cookie: owner.cookie },
			{ ...owner.headers, Origin: "https://foreign.example" },
			{ ...owner.headers, "Sec-Fetch-Site": "cross-site" },
			{ ...owner.headers, "X-CSRF-Token": reader.csrf },
		];
		for (const rejected of headers) {
			const response = await article(rejected, "{");
			expect(response.status).toBe(401);
			expect(response.headers.get("Cache-Control")).toBe("private, no-store");
			expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
		}
		const consent = await article({ ...owner.headers, "X-Article-Consent": "no" }, "{");
		expect(consent.status).toBe(400);
		expect(await consent.text()).toContain("processing consent");
		await env.JOB_DB.prepare("UPDATE auth_sessions SET revoked_at=? WHERE token_hash=?")
			.bind(Date.now(), owner.tokenHash)
			.run();
		expect((await article(owner.headers)).status).toBe(401);
		expect((await env.R2_BUCKET.list()).objects).toHaveLength(0);
	});

	it("stores canonical private JSON and restricts account reads and PC original delivery", async () => {
		const owner = await seedSession(env.JOB_DB, { admin: true });
		const other = await seedSession(env.JOB_DB, { admin: true });
		const response = await article({
			...owner.headers,
			"Content-Type": 'application/json; charset="UTF-8"',
		});
		expect(response.status, await response.clone().text()).toBe(201);
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		const saved = await response.json<SavedArticle>();
		expect(saved).toMatchObject({
			source_id: `ownerupload:${saved.id}`,
			format: "article",
			title: capture.title,
			author: "Unknown author",
			visibility: "private",
			reading_ready: false,
		});
		const original = await env.R2_BUCKET.get(`owner-uploads/${saved.id}/original.txt`);
		expect(original).not.toBeNull();
		const canonical = await original?.text();
		expect(JSON.parse(canonical ?? "{}")).toEqual({
			...capture,
			captured_at: "2026-12-20T20:05:06.000Z",
		});
		const row = await env.JOB_DB.prepare(`SELECT u.*,b.provenance,b.epub_url FROM owner_uploads u
			JOIN source_books b ON b.source_id=u.source_id WHERE u.id=?`)
			.bind(saved.id)
			.first<{
				format: string;
				user_id: string;
				visibility: string;
				sha256: string;
				byte_size: number;
				provenance: string;
				epub_url: string;
			}>();
		expect(row).toMatchObject({
			format: "txt",
			user_id: owner.id,
			visibility: "private",
			sha256: original?.customMetadata?.sha256,
			byte_size: new TextEncoder().encode(canonical).length,
			epub_url: `https://openshelf.invalid/owner-uploads/${saved.id}`,
		});
		expect(JSON.parse(row?.provenance ?? "{}")).toEqual({
			user_upload: true,
			visibility: "private",
			upload_id: saved.id,
			format: "article",
			article_version: 1,
			sha256: row?.sha256,
			rights_acknowledged: true,
			public_publication_acknowledged: false,
		});
		const path = `/uploads/${saved.id}`;
		expect((await request(path)).status).toBe(404);
		expect((await request(path, { headers: other.headers })).status).toBe(404);
		expect(await (await request(path, { headers: owner.headers })).json()).toEqual(saved);
		await env.JOB_DB.prepare("UPDATE users SET admin=0 WHERE id=?").bind(owner.id).run();
		expect(await (await request("/uploads", { headers: owner.headers })).json()).toMatchObject({
			uploads: [saved],
		});

		const pc = { Authorization: `Bearer ${env.PC_TOKEN}` };
		const processor = `/internal/uploads/${saved.id}`;
		const lease = crypto.randomUUID();
		expect((await request(processor, { headers: pc })).status).toBe(404);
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
				saved.source_id,
				jobId,
				lease,
				expiry,
				now,
				now,
			),
		]);
		const leaseHeaders = { ...pc, "X-Lease-Token": lease };
		const download = await request(processor, { headers: leaseHeaders });
		expect(download.status).toBe(200);
		expect(await download.text()).toBe(canonical);
		await env.JOB_DB.prepare("UPDATE generation_jobs SET lease_until=? WHERE id=?")
			.bind(now, jobId)
			.run();
		expect((await request(processor, { headers: leaseHeaders })).status).toBe(404);
	});

	it("limits bytes before parsing and rejects incompatible content encodings", async () => {
		const owner = await seedSession(env.JOB_DB, { admin: true });
		const headers = owner.headers;
		const incompatible: Record<string, string>[] = [
			{ "Content-Type": "application/json; charset=iso-8859-1" },
			{ "Content-Type": "multipart/form-data; boundary=test" },
			{ "Content-Encoding": "gzip" },
		];
		for (const extra of incompatible) {
			expect((await article({ ...headers, ...extra })).status).toBe(400);
		}
		const declared = await article(
			{ ...headers, "Content-Length": String(MAX_ARTICLE_BYTES + 1) },
			"{",
		);
		expect(declared.status).toBe(413);
		const streamed = await article(
			headers,
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new Uint8Array(MAX_ARTICLE_BYTES));
					controller.enqueue(new Uint8Array(1));
					controller.close();
				},
			}),
		);
		expect(streamed.status).toBe(413);
		expect((await article(headers, Uint8Array.of(0x22, 0xc0, 0xaf, 0x22))).status).toBe(400);
		expect((await env.R2_BUCKET.list()).objects).toHaveLength(0);

		const body = new Uint8Array(MAX_ARTICLE_BYTES).fill(32);
		body.set(new TextEncoder().encode(JSON.stringify(capture)));
		expect((await article(headers, body)).status).toBe(201);
	});

	it("rejects duplicate keys, invalid shapes and aggregate limits without echoing input", async () => {
		const { headers } = await seedSession(env.JOB_DB, { admin: true });
		const encoded = JSON.stringify(capture);
		const extra = "PRIVATE_SYNTHETIC_SENTINEL";
		const bad = [
			encoded.replace('{"title":', '{"tit\\u006ce":"duplicate","title":'),
			encoded.replace('"id":"h_1"', '"id":"h_1","id":"h_1"'),
			JSON.stringify({ ...capture, visibility: "public", publish: "yes" }),
			JSON.stringify({ ...capture, captured_at: "2026-02-30T00:00:00Z" }),
			JSON.stringify({ ...capture, source_url: "https://name:pass@article.example/" }),
			JSON.stringify({ ...capture, blocks: [{ ...capture.blocks[0], [extra]: "arbitrary" }] }),
			JSON.stringify({ ...capture, blocks: [capture.blocks[0], capture.blocks[0]] }),
			JSON.stringify({ ...capture, blocks: [{ ...capture.blocks[0], text: `<!--${extra}-->` }] }),
			JSON.stringify({ ...capture, blocks: [{ ...capture.blocks[0], text: "a\u0085b" }] }),
			JSON.stringify({ ...capture, blocks: [{ ...capture.blocks[0], text: "a\ud800b" }] }),
			JSON.stringify({ ...capture, blocks: [{ ...capture.blocks[0], text: "a\uffffb" }] }),
			JSON.stringify({ ...capture, blocks: [{ ...capture.blocks[0], linked_chars: "99" }] }),
			JSON.stringify({ ...capture, blocks: [{ ...capture.blocks[2], rows: [["A"]] }] }),
			JSON.stringify({
				...capture,
				blocks: [{ id: "list", type: "list", items: ["中".repeat(4001), "📚".repeat(2000)] }],
			}),
			JSON.stringify({
				...capture,
				blocks: Array.from({ length: 11 }, (_, index) => ({
					...capture.blocks[2],
					id: `table_${index}`,
				})),
			}),
			JSON.stringify({
				...capture,
				blocks: Array.from({ length: 26 }, (_, index) => ({
					id: `p_${index}`,
					type: "paragraph",
					text: "📚".repeat(4000),
				})),
			}),
		];
		for (const body of bad) {
			const response = await article(headers, body);
			expect(response.status, body.slice(0, 260)).toBe(400);
			const payload = await response.json<{ error: { code: string; message: string } }>();
			expect(payload.error.code).toBe("INVALID_ARTICLE");
			expect(payload.error.message).not.toContain(extra);
		}
		expect(
			await env.JOB_DB.prepare("SELECT COUNT(*) AS count FROM owner_uploads").first("count"),
		).toBe(0);
		expect((await env.R2_BUCKET.list()).objects).toHaveLength(0);
	});

	it("uses the shared quota and keeps article out of the multipart format enum", async () => {
		const { headers } = await seedSession(env.JOB_DB, { admin: true });
		const createDocument = (format: string) => {
			const body = new FormData();
			body.set("file", new File(["Synthetic text"], "original.txt"));
			body.set("format", format);
			body.set("title", "Synthetic Document");
			body.set("author", "Writer");
			body.set("language", "en");
			body.set("rights", "yes");
			return request("/uploads", { method: "POST", headers, body });
		};
		expect((await createDocument("article")).status).toBe(400);
		const first = await createDocument("txt");
		expect(first.status).toBe(201);
		const { id } = await first.json<SavedArticle>();
		const stored = await env.JOB_DB.prepare("SELECT byte_size FROM owner_uploads WHERE id=?")
			.bind(id)
			.first<number>("byte_size");
		const enforceStoredLimit = env.JOB_DB.prepare(
			"UPDATE owner_uploads SET byte_size=? WHERE id=?",
		);
		await enforceStoredLimit.bind(256 * 1024 * 1024 - 1, id).run();
		expect((await article(headers)).status).toBe(429);
		expect((await env.R2_BUCKET.list({ prefix: "owner-uploads/" })).objects).toHaveLength(1);
		await enforceStoredLimit.bind(stored, id).run();
		for (let index = 0; index < 8; index++) expect((await createDocument("txt")).status).toBe(201);
		const responses = await Promise.all([article(headers), createDocument("txt")]);
		expect(responses.map(({ status }) => status).sort()).toEqual([201, 429]);
		expect((await env.R2_BUCKET.list({ prefix: "owner-uploads/" })).objects).toHaveLength(10);
		expect(
			await env.JOB_DB.prepare("SELECT COUNT(*) AS count FROM source_books").first("count"),
		).toBe(10);
	});

	it("publishes the closed block schema and consent header in OpenAPI", async () => {
		const schema = await request("/openapi.json");
		expect(schema.status).toBe(200);
		const { paths } = await schema.json<{ paths: Record<string, object> }>();
		expect(paths["/api/v1/uploads/articles"]).toMatchObject({
			post: {
				parameters: expect.arrayContaining([
					expect.objectContaining({ name: "x-article-consent", required: true }),
				]),
				requestBody: {
					content: {
						"application/json": {
							schema: {
								additionalProperties: false,
								properties: {
									blocks: {
										minItems: 1,
										maxItems: 1000,
										items: {
											oneOf: ["heading", "paragraph", "caption", "list", "table"].map((type) =>
												expect.objectContaining({
													additionalProperties: false,
													properties: expect.objectContaining({
														type: expect.objectContaining({ enum: [type] }),
													}),
												}),
											),
										},
									},
								},
							},
						},
					},
				},
			},
		});
	});
});
