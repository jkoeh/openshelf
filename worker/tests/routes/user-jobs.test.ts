import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import app from "../../src/index";
import type { Env } from "../../src/types";
import { r2Key } from "../../src/utils/r2-keys";
import { seedSession } from "../session";

const ownerToken = "test-owner-token-longer-than-twenty-four";
const pcToken = "test-consumer-token-longer-than-twenty-four";
const limiter = { limit: async () => ({ success: true }) } as RateLimit;
const bindings: Env = {
	R2_BUCKET: env.R2_BUCKET,
	JOB_DB: env.JOB_DB,
	OWNER_TOKEN: ownerToken,
	PC_TOKEN: pcToken,
	SEARCH_RATE_LIMITER: limiter,
	CREATE_RATE_LIMITER: limiter,
	AUTH_RATE_LIMITER: limiter,
};
const ownerHeaders = { Authorization: `Bearer ${ownerToken}` };
const pcHeaders = { Authorization: `Bearer ${pcToken}` };
const request = (
	path: string,
	method = "GET",
	options: {
		body?: unknown;
		headers?: Record<string, string>;
		bucket?: R2Bucket;
	} = {},
) =>
	app.request(
		`https://test.example/api/v1${path}`,
		{
			method,
			headers: {
				...(options.body ? { "Content-Type": "application/json" } : {}),
				...options.headers,
			},
			body: options.body ? JSON.stringify(options.body) : undefined,
		},
		{ ...bindings, R2_BUCKET: options.bucket ?? bindings.R2_BUCKET },
	);
const jobs = "/generation-jobs";
const internalJobs = `/internal${jobs}`;
const rendition = "kokoro-af-heart";
const authorSlug = "user-book";
type Lease = { id: string; build_id: string; lease_token: string };

async function savedUpload(userId: string | null, visibility = "private") {
	const id = crypto.randomUUID();
	const source_id = `ownerupload:${id}`;
	const title = `Unpublished manuscript ${id}`;
	const author = "Private author";
	const now = new Date().toISOString();
	await env.JOB_DB.batch([
		env.JOB_DB.prepare(`INSERT INTO source_books(source_id,title,author,epub_url,updated_at,language,provenance)
			VALUES(?,?,?,?,?,'en',?)`).bind(
			source_id,
			title,
			author,
			`https://test.example/original/${id}`,
			now,
			JSON.stringify({
				user_upload: !!userId,
				upload_id: id,
				visibility,
			}),
		),
		env.JOB_DB.prepare(`INSERT INTO owner_uploads(id,source_id,format,sha256,byte_size,created_at,user_id,visibility)
			VALUES(?,?,'txt',?,1,?,?,?)`).bind(id, source_id, "a".repeat(64), now, userId, visibility),
	]);
	return { id, source_id, title, author };
}

async function claim(capabilities: Record<string, boolean | string> = { user_documents: true }) {
	const response = await request(`${internalJobs}/claim`, "POST", {
		headers: pcHeaders,
		body: capabilities,
	});
	expect(response.status).toBe(200);
	return (await response.json<{ job: Lease | null }>()).job;
}

const start = (sourceId: string, headers: Record<string, string>) =>
	request(jobs, "POST", { headers, body: { source_id: sourceId } });

const indexRow = (id: string) =>
	env.JOB_DB.prepare(
		"SELECT current_build FROM published_books WHERE author_slug=? AND title_slug=?",
	)
		.bind(authorSlug, id)
		.first();

async function putArtifacts(upload: Awaited<ReturnType<typeof savedUpload>>, build: string) {
	await env.R2_BUCKET.put(
		r2Key.bookManifest(authorSlug, upload.id),
		JSON.stringify({
			title: upload.title,
			author: upload.author,
			source: "local",
			renditions: { [rendition]: { current_build: build } },
		}),
	);
	await env.R2_BUCKET.put(
		r2Key.renditionManifest(authorSlug, upload.id, rendition, build),
		JSON.stringify({
			version: 2,
			build,
			total_duration_seconds: 1,
			sections: [{ sequence: 1 }],
		}),
	);
	await env.R2_BUCKET.put(r2Key.sectionData(authorSlug, upload.id, rendition, build), "{}");
	await env.R2_BUCKET.put(r2Key.audio(authorSlug, upload.id, rendition, build, 1), "audio");
}

describe("account document jobs", () => {
	it.each([true, false])(
		"authorizes PDF preview from the current creator role (admin=%s)",
		async (admin) => {
			const user = await seedSession(env.JOB_DB, { admin });
			const upload = await savedUpload(user.id);
			await env.JOB_DB.batch([
				env.JOB_DB.prepare("UPDATE owner_uploads SET format='pdf' WHERE id=?").bind(upload.id),
				env.JOB_DB.prepare(
					"UPDATE source_books SET provenance=json_set(provenance,'$.format','pdf','$.pdf_review',1) WHERE source_id=?",
				).bind(upload.source_id),
			]);
			const { id } = await (await start(upload.source_id, user.headers)).json<{ id: string }>();
			const capabilities = { user_documents: true, job_id: id };
			expect(await claim(capabilities)).toBeNull();
			expect(await claim({ ...capabilities, pdf_layout: true })).toMatchObject({
				id,
				pdf_review: admin,
			});
		},
	);

	it("requires the creator's active owner role and an article-capable PC for articles", async () => {
		const owner = await seedSession(env.JOB_DB, { admin: true });
		const upload = await savedUpload(owner.id);
		await env.JOB_DB.prepare(
			"UPDATE source_books SET provenance=json_set(provenance,'$.article_version',1,'$.format','article') WHERE source_id=?",
		)
			.bind(upload.source_id)
			.run();
		const setRole = (admin: number) =>
			env.JOB_DB.prepare("UPDATE users SET admin=? WHERE id=?").bind(admin, owner.id).run();
		await setRole(0);
		expect((await start(upload.source_id, owner.headers)).status).toBe(404);
		await setRole(1);
		const job = await (await start(upload.source_id, owner.headers)).json<{
			id: string;
		}>();
		const capabilities = {
			user_documents: true,
			articles: true,
			job_id: job.id,
		};
		expect(await claim({ ...capabilities, articles: false })).toBeNull();
		expect(await claim({ ...capabilities, user_documents: false })).toBeNull();
		await setRole(0);
		expect(await claim(capabilities)).toBeNull();
		expect((await request(`${jobs}/${job.id}`, "GET", { headers: owner.headers })).status).toBe(
			200,
		);
		expect(
			(
				await request(`${jobs}/${job.id}/cancel`, "POST", {
					headers: owner.headers,
				})
			).status,
		).toBe(200);
		const retry = () => request(`${jobs}/${job.id}/retry`, "POST", { headers: owner.headers });
		expect((await retry()).status).toBe(404);
		await setRole(1);
		expect((await retry()).status).toBe(200);
		expect(await claim(capabilities)).toMatchObject({ id: job.id });
	});

	it("limits create, status, cancel and retry to the creator's session", async () => {
		const creator = await seedSession(env.JOB_DB);
		const admin = await seedSession(env.JOB_DB, { admin: true });
		const upload = await savedUpload(creator.id);
		const missing = await start(`ownerupload:${crypto.randomUUID()}`, {});
		const denied = await start(upload.source_id, admin.headers);
		expect(denied.status).toBe(404);
		expect(await denied.json()).toEqual(await missing.json());
		expect((await start(upload.source_id, ownerHeaders)).status).toBe(404);
		expect((await start(upload.source_id, { Cookie: creator.cookie })).status).toBe(404);
		for (const unsupported of [{ mode: "expressive" }, { regenerate: true }]) {
			expect(
				(
					await request(jobs, "POST", {
						headers: creator.headers,
						body: { source_id: upload.source_id, ...unsupported },
					})
				).status,
			).toBe(400);
		}
		const response = await start(upload.source_id, creator.headers);
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		const { id } = await response.json<{ id: string }>();
		for (const headers of [{}, admin.headers, ownerHeaders, pcHeaders]) {
			expect((await request(`${jobs}/${id}`, "GET", { headers })).status).toBe(404);
			for (const action of ["cancel", "retry"]) {
				expect((await request(`${jobs}/${id}/${action}`, "POST", { headers })).status).toBe(404);
			}
		}
		const status = await request(`${jobs}/${id}`, "GET", {
			headers: { Cookie: creator.cookie },
		});
		expect(status.headers.get("Cache-Control")).toBe("private, no-store");
		expect(await status.json()).toMatchObject({
			state: "queued",
			can_retry: false,
		});
		const canceled = await request(`${jobs}/${id}/cancel`, "POST", {
			headers: creator.headers,
		});
		expect(await canceled.json()).toMatchObject({
			state: "canceled",
			can_retry: true,
		});
		const repeated = await start(upload.source_id, creator.headers);
		expect(await repeated.json()).toMatchObject({ id, state: "canceled" });
		const retried = await request(`${jobs}/${id}/retry`, "POST", {
			headers: creator.headers,
		});
		expect(await retried.json()).toMatchObject({
			id,
			state: "queued",
			can_retry: false,
		});
	});

	it("preserves legacy processor eligibility and redacts account jobs in Studio", async () => {
		const creator = await seedSession(env.JOB_DB);
		const upload = await savedUpload(creator.id);
		const legacy = await savedUpload(null, "public");
		const accountJob = await (await start(upload.source_id, creator.headers)).json<{
			id: string;
		}>();
		const legacyJob = await (await start(legacy.source_id, ownerHeaders)).json<{
			id: string;
		}>();
		expect(await claim({})).toBeNull();
		expect(await claim({ documents: true, job_id: accountJob.id })).toBeNull();
		expect(await claim({ user_documents: true, job_id: legacyJob.id })).toBeNull();
		const listed = await request(`/admin${jobs}`, "GET", {
			headers: ownerHeaders,
		});
		const queue = await listed.json<{ active: { id: string }[] }>();
		expect(queue.active.find(({ id }) => id === accountJob.id)).toMatchObject({
			source_id: "user-document",
			title: "User document",
			author: "Private",
			rendition: null,
			author_slug: null,
			title_slug: null,
		});
		expect(JSON.stringify(queue)).not.toContain(upload.id);
		expect(queue.active.find(({ id }) => id === accountJob.id)).not.toHaveProperty("language");
		const priority = await request(`/admin${jobs}/${accountJob.id}/priority`, "POST", {
			headers: ownerHeaders,
			body: { priority: "high" },
		});
		expect(priority.status).toBe(404);
		expect(await claim({ documents: true })).toMatchObject({
			id: legacyJob.id,
		});
		expect(await claim()).toMatchObject({ id: accountJob.id });
	});

	it("charges starts and blocks quota-exhausted reclaims per account", async () => {
		const creator = await seedSession(env.JOB_DB);
		const other = await seedSession(env.JOB_DB);
		const first = await savedUpload(creator.id);
		const second = await savedUpload(creator.id);
		const third = await savedUpload(creator.id);
		const firstJob = await (await start(first.source_id, creator.headers)).json<{ id: string }>();
		await request(`${jobs}/${firstJob.id}/cancel`, "POST", {
			headers: creator.headers,
		});
		expect(
			(
				await request(`${jobs}/${firstJob.id}/retry`, "POST", {
					headers: creator.headers,
				})
			).status,
		).toBe(200);
		const secondJob = await (await start(second.source_id, creator.headers)).json<{ id: string }>();
		const expired = await claim({ user_documents: true, job_id: secondJob.id });
		expect(expired?.id).toBe(secondJob.id);
		await env.JOB_DB.prepare("UPDATE generation_jobs SET lease_until='2000-01-01' WHERE id=?")
			.bind(secondJob.id)
			.run();
		expect(await claim({ user_documents: true, job_id: secondJob.id })).toBeNull();
		expect((await start(third.source_id, creator.headers)).status).toBe(429);
		const firstLease = (await claim())!;
		expect(firstLease.id).toBe(firstJob.id);
		const released = await request(`${internalJobs}/${firstJob.id}/release`, "POST", {
			headers: pcHeaders,
			body: { lease_token: firstLease.lease_token },
		});
		expect(released.status).toBe(200);
		expect(await claim()).toMatchObject({ id: firstJob.id, attempts: 1 });
		const otherUpload = await savedUpload(other.id);
		const started = await start(otherUpload.source_id, other.headers);
		expect(started.status).toBe(200);
		const otherJob = await started.json<{ id: string }>();
		expect(await claim()).toMatchObject({ id: otherJob.id });
		expect(
			await env.JOB_DB.prepare("SELECT COUNT(*) FROM generation_starts WHERE user_id=?")
				.bind(creator.id)
				.first("COUNT(*)"),
		).toBe(3);
	});

	it.each(["private", "public"])(
		"verifies account %s output before completing",
		async (visibility) => {
			const creator = await seedSession(env.JOB_DB);
			const upload = await savedUpload(creator.id, visibility);
			const job = await (await start(upload.source_id, creator.headers)).json<{
				id: string;
			}>();
			const lease = (await claim({ user_documents: true, job_id: job.id }))!;
			await putArtifacts(upload, lease.build_id);
			const finish = {
				success: true,
				author_slug: authorSlug,
				title_slug: upload.id,
				lease_token: lease.lease_token,
			};
			const path = `${internalJobs}/${job.id}/finish`;
			const wrongBook = await request(path, "POST", {
				headers: pcHeaders,
				body: { ...finish, title_slug: crypto.randomUUID() },
			});
			expect(await wrongBook.json()).toMatchObject({
				error: { code: "WRONG_EDITION" },
			});
			const missing = await request(path, "POST", {
				headers: pcHeaders,
				body: finish,
			});
			expect(await missing.json()).toMatchObject({
				error: { code: "NOT_PUBLISHED" },
			});
			expect(await indexRow(upload.id)).toBeNull();
			await env.R2_BUCKET.put(r2Key.epub(authorSlug, upload.id), "epub");
			const audioKey = r2Key.audio(authorSlug, upload.id, rendition, lease.build_id, 1);
			await env.R2_BUCKET.put(audioKey, "");
			const bucket = {
				get: env.R2_BUCKET.get.bind(env.R2_BUCKET),
				head: env.R2_BUCKET.head.bind(env.R2_BUCKET),
				list: (options: R2ListOptions) => env.R2_BUCKET.list({ ...options, limit: 1 }),
			} as R2Bucket;
			const incomplete = await request(path, "POST", {
				headers: pcHeaders,
				body: finish,
				bucket,
			});
			expect(await incomplete.json()).toMatchObject({
				error: { code: "NOT_PUBLISHED" },
			});
			await env.R2_BUCKET.put(audioKey, "audio");
			const done = await request(path, "POST", {
				headers: pcHeaders,
				body: finish,
				bucket,
			});
			expect(done.status).toBe(200);
			expect(await done.json()).toMatchObject({
				state: "completed",
				title_slug: upload.id,
			});
			const indexed = await indexRow(upload.id);
			if (visibility === "public") expect(indexed).toEqual({ current_build: lease.build_id });
			else expect(indexed).toBeNull();
			expect((await request(`${jobs}/${job.id}`)).status).toBe(404);
		},
	);

	it.each(["cancel", "release"])(
		"guards public upload completion when %s races with finish",
		async (action) => {
			const creator = await seedSession(env.JOB_DB);
			const upload = await savedUpload(creator.id, "public");
			const { id } = await (await start(upload.source_id, creator.headers)).json<{ id: string }>();
			const lease = (await claim())!;
			await putArtifacts(upload, lease.build_id);
			const epubKey = r2Key.epub(authorSlug, upload.id);
			await env.R2_BUCKET.put(epubKey, "epub");
			const bucket = {
				get: env.R2_BUCKET.get.bind(env.R2_BUCKET),
				list: env.R2_BUCKET.list.bind(env.R2_BUCKET),
				head: async (key: string) => {
					if (key === epubKey) {
						const interrupted =
							action === "release"
								? await request(`${internalJobs}/${id}/release`, "POST", {
										headers: pcHeaders,
										body: { lease_token: lease.lease_token },
									})
								: await request(`${jobs}/${id}/cancel`, "POST", {
										headers: creator.headers,
									});
						expect(interrupted.status).toBe(200);
					}
					return env.R2_BUCKET.head(key);
				},
			} as R2Bucket;
			const result = await request(`${internalJobs}/${id}/finish`, "POST", {
				headers: pcHeaders,
				bucket,
				body: {
					success: true,
					author_slug: authorSlug,
					title_slug: upload.id,
					lease_token: lease.lease_token,
				},
			});
			expect(result.status).toBe(409);
			expect(await result.json()).toMatchObject({
				error: { code: "LEASE_LOST" },
			});
			expect(await indexRow(upload.id)).toBeNull();
			expect(
				await env.JOB_DB.prepare(
					"SELECT author_slug,title_slug FROM source_books WHERE source_id=?",
				)
					.bind(upload.source_id)
					.first(),
			).toEqual({ author_slug: null, title_slug: null });
		},
	);
});
