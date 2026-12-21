import { createRoute, z } from "@hono/zod-openapi";
import { ErrorSchema } from "../schemas/error";
import type { Env } from "../types";
import { credentialStatus, noStore } from "../utils/job-auth";
import { JobErrorCode, publicJobError } from "../utils/generation-errors";
import { adminCredentialStatus } from "../utils/google-admin";
import { createOpenAPIApp } from "../utils/openapi-app";
import { r2Key } from "../utils/r2-keys";
import { SourceIdSchema, sourceTitleSlug } from "../utils/source-editions";
import { preparePublishedBook, syncPublishedBook } from "../utils/published-catalog";
import { sessionUser } from "../utils/session";

const Id = z.object({
	id: z
		.string()
		.uuid()
		.openapi({ param: { name: "id", in: "path" } }),
});
const Job = z
	.object({
		id: z.string(),
		source_id: z.string(),
		mode: z.enum(["standard", "expressive"]),
		state: z.enum(["queued", "running", "completed", "failed", "canceled"]),
		stage: z.string(),
		author_slug: z.string().nullable(),
		title_slug: z.string().nullable(),
		error_code: JobErrorCode.nullable(),
		can_retry: z.boolean().optional(),
		created_at: z.string(),
		updated_at: z.string(),
	})
	.openapi("GenerationJob");
const TargetRendition = z.enum(["kokoro-af-heart", "qwen3-serena", "chatterbox-af-heart"]);
const ManagedJob = Job.extend({
	title: z.string(),
	author: z.string(),
	rendition: TargetRendition.nullable(),
	priority: z.number().int().min(0).max(1),
	attempts: z.number().int(),
	lease_until: z.string().nullable(),
}).openapi("ManagedGenerationJob");
const ManagedList = z.object({
	active: z.array(ManagedJob),
	recent: z.array(ManagedJob),
});
const Priority = z.object({ priority: z.enum(["normal", "high"]) });
const Create = z.object({
	source_id: z.union([
		SourceIdSchema,
		z.string().regex(/^ownerupload:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/),
	]),
	mode: z.enum(["standard", "expressive"]).default("standard"),
	regenerate: z.boolean().default(false),
});
const Claim = z.object({
	job_id: z.string().uuid().optional(),
	english: z.boolean().default(true),
	expressive: z.boolean().default(false),
	mandarin: z.boolean().default(false),
	documents: z.boolean().default(false),
	user_documents: z.boolean().default(false),
	articles: z.boolean().default(false),
	pdf_layout: z.boolean().default(false),
});
const Lease = z.object({ lease_token: z.string().uuid() });
const Progress = Lease.extend({
	stage: z.enum(["download", "parse", "direction", "synthesis", "alignment", "encode", "upload"]),
});
const Finish = Lease.extend({
	success: z.boolean(),
	author_slug: z
		.string()
		.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
		.optional(),
	title_slug: z
		.string()
		.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
		.optional(),
	error_code: z.string().max(60).optional(),
});
const ClaimJob = Job.extend({
	error_code: z.string().nullable(),
	build_id: z.string(),
	attempts: z.number().int(),
	epub_url: z.string().url(),
	title: z.string(),
	author: z.string(),
	language: z.enum(["en", "zh"]),
	epub_sha256: z.string().nullable(),
	provenance: z.record(z.unknown()),
	pdf_review: z.boolean(),
	lease_token: z.string(),
});
const ClaimResponse = z.object({ job: ClaimJob.nullable() });
const Ok = z.object({ ok: z.literal(true) });
const error = {
	description: "Error",
	content: { "application/json": { schema: ErrorSchema } },
};
const jobResponse = {
	description: "Job",
	content: { "application/json": { schema: Job } },
};
const create = createRoute({
	method: "post",
	path: "/",
	tags: ["generation"],
	summary: "Request a capped fixed-voice generation job",
	request: { body: { content: { "application/json": { schema: Create } } } },
	responses: {
		200: jobResponse,
		400: error,
		401: error,
		404: error,
		409: error,
		429: error,
		503: error,
	},
});
const status = createRoute({
	method: "get",
	path: "/:id",
	tags: ["generation"],
	summary: "Read generation job status",
	request: { params: Id },
	responses: {
		200: jobResponse,
		400: error,
		401: error,
		404: error,
		429: error,
		503: error,
	},
});
const cancel = createRoute({
	method: "post",
	path: "/:id/cancel",
	tags: ["generation"],
	summary: "Authorized user cancels queued or running work",
	request: { params: Id },
	responses: {
		200: jobResponse,
		400: error,
		401: error,
		404: error,
		409: error,
		429: error,
		503: error,
	},
});
const retry = createRoute({
	method: "post",
	path: "/:id/retry",
	tags: ["generation"],
	summary: "Retry failed or canceled job in its original build",
	request: { params: Id },
	responses: {
		200: jobResponse,
		400: error,
		401: error,
		404: error,
		409: error,
		429: error,
		503: error,
	},
});
const listManaged = createRoute({
	method: "get",
	path: "/",
	tags: ["generation-owner"],
	summary: "List active and recent generation jobs for the owner",
	responses: {
		200: {
			description: "Bounded owner queue",
			content: { "application/json": { schema: ManagedList } },
		},
		401: error,
		429: error,
		503: error,
	},
});
const setPriority = createRoute({
	method: "post",
	path: "/:id/priority",
	tags: ["generation-owner"],
	summary: "Set queued job priority",
	request: {
		params: Id,
		body: { content: { "application/json": { schema: Priority } } },
	},
	responses: {
		200: {
			description: "Updated job",
			content: { "application/json": { schema: ManagedJob } },
		},
		400: error,
		401: error,
		404: error,
		409: error,
		429: error,
		503: error,
	},
});
const claim = createRoute({
	method: "post",
	path: "/claim",
	tags: ["generation-internal"],
	summary: "PC claims one job",
	request: { body: { content: { "application/json": { schema: Claim } } } },
	responses: {
		200: {
			description: "Leased job or no work",
			content: { "application/json": { schema: ClaimResponse } },
		},
		401: error,
		429: error,
		503: error,
	},
});
const heartbeat = createRoute({
	method: "post",
	path: "/:id/heartbeat",
	tags: ["generation-internal"],
	summary: "Renew PC lease",
	request: {
		params: Id,
		body: { content: { "application/json": { schema: Lease } } },
	},
	responses: {
		200: {
			description: "Renewed",
			content: { "application/json": { schema: Ok } },
		},
		400: error,
		401: error,
		409: error,
		429: error,
		503: error,
	},
});
const release = createRoute({
	method: "post",
	path: "/:id/release",
	tags: ["generation-internal"],
	summary: "Release PC lease for resumption",
	request: {
		params: Id,
		body: { content: { "application/json": { schema: Lease } } },
	},
	responses: {
		200: {
			description: "Released",
			content: { "application/json": { schema: Ok } },
		},
		400: error,
		401: error,
		409: error,
		429: error,
		503: error,
	},
});
const progress = createRoute({
	method: "post",
	path: "/:id/progress",
	tags: ["generation-internal"],
	summary: "Report PC stage",
	request: {
		params: Id,
		body: { content: { "application/json": { schema: Progress } } },
	},
	responses: {
		200: {
			description: "Updated",
			content: { "application/json": { schema: Ok } },
		},
		400: error,
		401: error,
		409: error,
		429: error,
		503: error,
	},
});
const finish = createRoute({
	method: "post",
	path: "/:id/finish",
	tags: ["generation-internal"],
	summary: "Verify and finish PC job",
	request: {
		params: Id,
		body: { content: { "application/json": { schema: Finish } } },
	},
	responses: {
		200: jobResponse,
		400: error,
		401: error,
		409: error,
		429: error,
		503: error,
	},
});

interface Row {
	id: string;
	source_id: string;
	mode: "standard" | "expressive";
	build_id: string;
	state: "queued" | "running" | "completed" | "failed" | "canceled";
	stage: string;
	attempts: number;
	author_slug: string | null;
	title_slug: string | null;
	error_code: string | null;
	created_at: string;
	updated_at: string;
}
interface ManagedRow extends Row {
	title: string;
	author: string;
	language: string;
	priority: number;
	lease_until: string | null;
	account_upload: number;
}
interface AccountUpload {
	id: string;
	user_id: string;
	visibility: "private" | "public";
	article_version: number | null;
}
const privateNoStore = { "Cache-Control": "private, no-store" };
const GLOBAL_DAILY_STARTS = 300;
const USER_DAILY_STARTS = 3;
const jobNotFound = { error: { code: "NOT_FOUND", message: "Job not found" } };
const sourceNotFound = {
	error: { code: "NOT_FOUND", message: "Source edition not indexed" },
};
const isDocument = (sourceId: string) => sourceId.startsWith("ownerupload:");
const canRetry = (row: Row) => ["failed", "canceled"].includes(row.state) && row.attempts < 3;
function publicJob(row: Row, accountUpload = false): z.infer<typeof Job> {
	return {
		id: row.id,
		source_id: row.source_id,
		mode: row.mode,
		state: row.state,
		stage: row.stage,
		author_slug: row.author_slug,
		title_slug: row.title_slug,
		error_code: publicJobError(row.error_code),
		created_at: row.created_at,
		updated_at: row.updated_at,
		...(accountUpload ? { can_retry: canRetry(row) } : {}),
	};
}
const fields =
	"id,source_id,mode,build_id,state,stage,attempts,author_slug,title_slug,error_code,created_at,updated_at";
const managedFields = `${fields
	.split(",")
	.map((field) => `j.${field}`)
	.join(
		",",
	)},j.priority,j.lease_until,b.title,b.author,b.language,(u.user_id IS NOT NULL) AS account_upload`;
const managedFrom = `FROM generation_jobs j JOIN source_books b ON b.source_id=j.source_id
	LEFT JOIN owner_uploads u ON u.source_id=j.source_id`;
function targetRendition(
	mode: Row["mode"],
	language: string | null,
): z.infer<typeof TargetRendition> | null {
	if (mode === "expressive") return "chatterbox-af-heart";
	if (language === "zh") return "qwen3-serena";
	if (language === "en") return "kokoro-af-heart";
	return null;
}
function managedJob(row: ManagedRow): z.infer<typeof ManagedJob> {
	return {
		...publicJob(row),
		...(row.account_upload
			? {
					source_id: "user-document",
					author_slug: null,
					title_slug: null,
					error_code: null,
				}
			: {}),
		title: row.account_upload ? "User document" : row.title,
		author: row.account_upload ? "Private" : row.author,
		rendition: row.account_upload ? null : targetRendition(row.mode, row.language),
		priority: row.priority,
		attempts: row.attempts,
		lease_until: row.lease_until,
	};
}
const now = () => new Date().toISOString();
const slug = (value: string) =>
	value
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
async function get(db: D1Database, id: string) {
	return db.prepare(`SELECT ${fields} FROM generation_jobs WHERE id=?`).bind(id).first<Row>();
}
async function getAccountUpload(db: D1Database, sourceId: string) {
	return isDocument(sourceId)
		? db
				.prepare(
					`SELECT u.id,u.user_id,u.visibility,json_extract(b.provenance,'$.article_version') AS article_version
					FROM owner_uploads u JOIN source_books b ON b.source_id=u.source_id
					WHERE u.source_id=? AND u.user_id IS NOT NULL`,
				)
				.bind(sourceId)
				.first<AccountUpload>()
		: null;
}
async function isUploadCreator(
	request: Request,
	env: Env,
	upload: AccountUpload,
	generating = false,
) {
	const user = await sessionUser(request, env);
	if (!user || user.id !== upload.user_id) return false;
	if (generating && upload.article_version !== null)
		return user.admin && upload.article_version === 1 && upload.visibility === "private";
	return true;
}
async function getManaged(db: D1Database, id: string) {
	return db
		.prepare(`SELECT ${managedFields} ${managedFrom} WHERE j.id=?`)
		.bind(id)
		.first<ManagedRow>();
}
async function auth(req: Request, env: Env, pc = false) {
	return pc ? credentialStatus(req, env, env.PC_TOKEN) : adminCredentialStatus(req, env);
}
function ready(env: Env) {
	return (
		!!env.JOB_DB &&
		!!env.OWNER_TOKEN &&
		!!env.PC_TOKEN &&
		!!env.AUTH_RATE_LIMITER &&
		!!env.SEARCH_RATE_LIMITER &&
		!!env.CREATE_RATE_LIMITER
	);
}
const reservation = (
	db: D1Database,
	id: string,
	timestamp: string,
	condition: string,
	values: string[],
	userId: string | null,
) =>
	db
		.prepare(`INSERT INTO generation_starts(id,day,created_at,user_id)
	SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM generation_starts WHERE day=?) < ${GLOBAL_DAILY_STARTS}
	AND (? IS NULL OR (SELECT COUNT(*) FROM generation_starts WHERE user_id=? AND day=?) < ${USER_DAILY_STARTS})
	AND ${condition}`)
		.bind(
			id,
			timestamp.slice(0, 10),
			timestamp,
			userId,
			timestamp.slice(0, 10),
			userId,
			userId,
			timestamp.slice(0, 10),
			...values,
		);

async function verifyPublished(
	env: Env,
	row: Row,
	author: string,
	title: string,
	accountUpload: boolean,
): Promise<boolean> {
	const language = await env
		.JOB_DB!.prepare("SELECT language FROM source_books WHERE source_id=?")
		.bind(row.source_id)
		.first<string>("language");
	const selectedRendition = targetRendition(row.mode, language);
	if (!selectedRendition) return false;
	const manifest = await env.R2_BUCKET.get(r2Key.bookManifest(author, title));
	if (!manifest) return false;
	const book = (await manifest.json().catch(() => null)) as {
		source?: string;
		renditions?: Record<string, { current_build?: string }>;
	} | null;
	if (
		book?.source !==
		(isDocument(row.source_id)
			? "local"
			: row.source_id.startsWith("standardebooks:")
				? "standard-ebooks"
				: row.source_id.startsWith("wikisource:")
					? "wikisource"
					: "gutenberg")
	)
		return false;
	if (book?.renditions?.[selectedRendition]?.current_build !== row.build_id) return false;
	const rendition = await env.R2_BUCKET.get(
		r2Key.renditionManifest(author, title, selectedRendition, row.build_id),
	);
	if (!rendition) return false;
	const data = (await rendition.json().catch(() => null)) as {
		version?: number;
		build?: string;
		sections?: { sequence: number }[];
	} | null;
	if (
		data?.version !== 2 ||
		data.build !== row.build_id ||
		!Array.isArray(data.sections) ||
		data.sections.length === 0
	)
		return false;
	const sequences = data.sections.map((section) => section?.sequence);
	if (sequences.some((sequence) => !Number.isInteger(sequence) || sequence < 1)) return false;
	const audioKeys = sequences.map((sequence) =>
		r2Key.audio(author, title, selectedRendition, row.build_id, sequence),
	);
	const sectionDataKey = r2Key.sectionData(author, title, selectedRendition, row.build_id);
	if (accountUpload) {
		const missing = new Set(audioKeys);
		if (missing.size !== sequences.length || sequences.length > 5000) return false;
		if (!(await env.R2_BUCKET.head(r2Key.epub(author, title)))?.size) return false;
		missing.add(sectionDataKey);
		const prefix = `${r2Key.buildPrefix(author, title, selectedRendition, row.build_id)}/`;
		let cursor: string | undefined;
		do {
			const page = await env.R2_BUCKET.list({ prefix, cursor });
			for (const object of page.objects) {
				if (object.size > 0) missing.delete(object.key);
			}
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor && missing.size);
		return missing.size === 0;
	}
	if (!(await env.R2_BUCKET.head(sectionDataKey))) return false;
	for (const key of audioKeys) {
		if (!(await env.R2_BUCKET.head(key))) return false;
	}
	return true;
}

const owner = createOpenAPIApp<{ Bindings: Env }>();
owner.openapi(create, async (c) => {
	if (!ready(c.env))
		return c.json(
			{
				error: { code: "UNAVAILABLE", message: "Generation is not configured" },
			},
			503,
		);
	const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
	if (!(await c.env.CREATE_RATE_LIMITER!.limit({ key: `create:${ip}` })).success)
		return c.json({ error: { code: "RATE_LIMITED", message: "Try again later" } }, 429);
	const { source_id, regenerate, mode } = c.req.valid("json");
	const db = c.env.JOB_DB!;
	const upload = await getAccountUpload(db, source_id);
	const source = await db
		.prepare("SELECT author_slug,language FROM source_books WHERE source_id=?")
		.bind(source_id)
		.first<{ author_slug: string | null; language: string }>();
	if (isDocument(source_id) && !source) return c.json(sourceNotFound, 404, privateNoStore);
	const cache = upload ? privateNoStore : noStore;
	if (upload) {
		if (!(await isUploadCreator(c.req.raw, c.env, upload, true)))
			return c.json(sourceNotFound, 404, cache);
		if (mode !== "standard" || regenerate)
			return c.json(
				{
					error: {
						code: "UNSUPPORTED_JOB",
						message: "A document upload supports one standard generation job",
					},
				},
				400,
				cache,
			);
	} else if (
		isDocument(source_id) ||
		mode === "expressive" ||
		regenerate ||
		c.req.header("Authorization")
	) {
		const authStatus = await auth(c.req.raw, c.env);
		if (authStatus)
			return c.json(
				{
					error: {
						code: authStatus === 429 ? "RATE_LIMITED" : "UNAUTHORIZED",
						message: "Invalid credential or too many attempts",
					},
				},
				authStatus,
			);
	}
	if (!source) return c.json(sourceNotFound, 404);
	if (
		!["en", "zh"].includes(source.language) ||
		(mode === "expressive" && source.language !== "en")
	)
		return c.json(
			{
				error: {
					code: "UNSUPPORTED_LANGUAGE",
					message: "Expressive audio is currently available for English editions only",
				},
			},
			400,
			cache,
		);
	if (
		await db
			.prepare(`SELECT 1 FROM book_deletions d JOIN source_books s
		ON s.author_slug=d.author_slug AND s.title_slug=d.title_slug WHERE s.source_id=?`)
			.bind(source_id)
			.first()
	)
		return c.json(
			{
				error: {
					code: "BOOK_DELETING",
					message: "Finish deleting this book before generating audio",
				},
			},
			409,
			cache,
		);
	const scope = upload ? "source_id=?" : "source_id=? AND state IN ('queued','running')";
	const findExisting = () =>
		db
			.prepare(
				`SELECT ${fields} FROM generation_jobs WHERE ${scope} ORDER BY created_at DESC LIMIT 1`,
			)
			.bind(source_id)
			.first<Row>();
	const existing = await findExisting();
	if (existing)
		return existing.mode === mode
			? c.json(publicJob(existing, !!upload), 200, cache)
			: c.json(
					{
						error: {
							code: "ACTIVE_JOB",
							message: "This edition already has an active job",
						},
					},
					409,
					cache,
				);
	if (source.author_slug && !regenerate)
		return c.json(
			{
				error: {
					code: "ALREADY_AVAILABLE",
					message: "This edition is already available",
				},
			},
			409,
			cache,
		);
	const timestamp = now(),
		id = crypto.randomUUID(),
		start = crypto.randomUUID(),
		build = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
	try {
		await db.batch([
			reservation(
				db,
				start,
				timestamp,
				`(SELECT COUNT(*) FROM generation_jobs WHERE state='queued') < 3 AND NOT EXISTS(SELECT 1 FROM generation_jobs WHERE ${scope})`,
				[source_id],
				upload?.user_id ?? null,
			),
			db
				.prepare(`INSERT INTO generation_jobs(id,source_id,mode,build_id,start_id,state,stage,created_at,updated_at)
			SELECT ?,?,?,?,?,'queued','queued',?,? WHERE EXISTS(SELECT 1 FROM generation_starts WHERE id=?)
			AND (SELECT COUNT(*) FROM generation_jobs WHERE state='queued') < 3`)
				.bind(id, source_id, mode, build, start, timestamp, timestamp, start),
		]);
	} catch {
		// Concurrent requests can race with an existing job in this source scope.
	}
	const job = (await get(db, id)) ?? (await findExisting());
	if (!job) {
		return c.json(
			{ error: { code: "LIMIT_REACHED", message: "Generation quota reached" } },
			429,
			cache,
		);
	}
	if (job.mode !== mode)
		return c.json(
			{
				error: {
					code: "ACTIVE_JOB",
					message: "This edition already has an active job",
				},
			},
			409,
			cache,
		);
	return c.json(publicJob(job, !!upload), 200, cache);
});
owner.openapi(status, async (c) => {
	if (!ready(c.env))
		return c.json(
			{
				error: { code: "UNAVAILABLE", message: "Generation is not configured" },
			},
			503,
		);
	const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
	if (!(await c.env.SEARCH_RATE_LIMITER!.limit({ key: `job-status:${ip}` })).success)
		return c.json({ error: { code: "RATE_LIMITED", message: "Try again later" } }, 429);
	const db = c.env.JOB_DB!;
	const job = await get(db, c.req.valid("param").id);
	if (!job) return c.json(jobNotFound, 404, privateNoStore);
	const upload = await getAccountUpload(db, job.source_id);
	if (upload) {
		return (await isUploadCreator(c.req.raw, c.env, upload))
			? c.json(publicJob(job, true), 200, privateNoStore)
			: c.json(jobNotFound, 404, privateNoStore);
	}
	if (isDocument(job.source_id)) {
		const authStatus = await auth(c.req.raw, c.env);
		if (authStatus)
			return c.json(
				{ error: { code: "UNAUTHORIZED", message: "Owner sign-in required" } },
				authStatus,
			);
	}
	return c.json(publicJob(job), 200, noStore);
});
owner.openapi(cancel, async (c) => {
	if (!ready(c.env))
		return c.json(
			{
				error: { code: "UNAVAILABLE", message: "Generation is not configured" },
			},
			503,
		);
	const db = c.env.JOB_DB!,
		id = c.req.valid("param").id;
	const existing = await get(db, id);
	if (!existing) return c.json(jobNotFound, 404, privateNoStore);
	const upload = await getAccountUpload(db, existing.source_id);
	if (upload && !(await isUploadCreator(c.req.raw, c.env, upload)))
		return c.json(jobNotFound, 404, privateNoStore);
	const authStatus = upload ? 0 : await auth(c.req.raw, c.env);
	if (authStatus)
		return c.json(
			{
				error: {
					code: authStatus === 429 ? "RATE_LIMITED" : "UNAUTHORIZED",
					message: "Invalid credential or too many attempts",
				},
			},
			authStatus,
		);
	const cache = upload ? privateNoStore : noStore;
	if (existing.state === "canceled") return c.json(publicJob(existing, !!upload), 200, cache);
	if (existing.state !== "queued" && existing.state !== "running")
		return c.json(
			{
				error: { code: "NOT_CANCELABLE", message: "Job has already finished" },
			},
			409,
			cache,
		);
	await db
		.prepare(`UPDATE generation_jobs SET state='canceled',stage='canceled',lease_token=NULL,lease_until=NULL,updated_at=?
		WHERE id=? AND state IN ('queued','running')`)
		.bind(now(), id)
		.run();
	const updated = await get(db, id);
	return updated?.state === "canceled"
		? c.json(publicJob(updated, !!upload), 200, cache)
		: c.json(
				{
					error: {
						code: "NOT_CANCELABLE",
						message: "Job has already finished",
					},
				},
				409,
				cache,
			);
});
owner.openapi(retry, async (c) => {
	if (!ready(c.env))
		return c.json(
			{
				error: { code: "UNAVAILABLE", message: "Generation is not configured" },
			},
			503,
		);
	const db = c.env.JOB_DB!,
		id = c.req.valid("param").id,
		job = await get(db, id);
	if (!job) return c.json(jobNotFound, 404, privateNoStore);
	const upload = await getAccountUpload(db, job.source_id);
	if (upload && !(await isUploadCreator(c.req.raw, c.env, upload, true)))
		return c.json(jobNotFound, 404, privateNoStore);
	const authStatus = upload ? 0 : await auth(c.req.raw, c.env);
	if (authStatus)
		return c.json(
			{
				error: {
					code: authStatus === 429 ? "RATE_LIMITED" : "UNAUTHORIZED",
					message: "Invalid credential or too many attempts",
				},
			},
			authStatus,
		);
	const cache = upload ? privateNoStore : noStore;
	if (
		await db
			.prepare(`SELECT 1 FROM book_deletions d JOIN source_books s
		ON s.author_slug=d.author_slug AND s.title_slug=d.title_slug WHERE s.source_id=?`)
			.bind(job.source_id)
			.first()
	)
		return c.json(
			{
				error: {
					code: "BOOK_DELETING",
					message: "Finish deleting this book before retrying audio",
				},
			},
			409,
			cache,
		);
	if (!canRetry(job))
		return c.json(
			{ error: { code: "NOT_RETRYABLE", message: "Job cannot be retried" } },
			409,
			cache,
		);
	const start = crypto.randomUUID(),
		timestamp = now();
	await db.batch([
		reservation(
			db,
			start,
			timestamp,
			"(SELECT COUNT(*) FROM generation_jobs WHERE state='queued') < 3 AND EXISTS(SELECT 1 FROM generation_jobs WHERE id=? AND state IN ('failed','canceled') AND attempts<3)",
			[id],
			upload?.user_id ?? null,
		),
		db
			.prepare(`UPDATE generation_jobs SET state='queued',stage='queued',start_id=?,error_code=NULL,updated_at=?
		WHERE id=? AND state IN ('failed','canceled') AND attempts<3 AND EXISTS(SELECT 1 FROM generation_starts WHERE id=?)
		AND (SELECT COUNT(*) FROM generation_jobs WHERE state='queued') < 3`)
			.bind(start, timestamp, id, start),
	]);
	const updated = await get(db, id);
	return updated?.state === "queued"
		? c.json(publicJob(updated, !!upload), 200, cache)
		: c.json(
				{
					error: { code: "LIMIT_REACHED", message: "Generation quota reached" },
				},
				429,
				cache,
			);
});

const management = createOpenAPIApp<{ Bindings: Env }>();
management.openapi(listManaged, async (c) => {
	if (!ready(c.env))
		return c.json(
			{
				error: { code: "UNAVAILABLE", message: "Generation is not configured" },
			},
			503,
		);
	const authStatus = await auth(c.req.raw, c.env);
	if (authStatus)
		return c.json(
			{
				error: {
					code: authStatus === 429 ? "RATE_LIMITED" : "UNAUTHORIZED",
					message: "Invalid credential or too many attempts",
				},
			},
			authStatus,
		);
	const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
	if (!(await c.env.SEARCH_RATE_LIMITER!.limit({ key: `owner-queue:${ip}` })).success)
		return c.json({ error: { code: "RATE_LIMITED", message: "Try again later" } }, 429);
	const db = c.env.JOB_DB!;
	const [active, recent] = await Promise.all([
		db
			.prepare(`SELECT ${managedFields} ${managedFrom}
			WHERE j.state IN ('queued','running')
			ORDER BY CASE WHEN j.state='running' THEN 0 ELSE 1 END,j.priority DESC,j.created_at LIMIT 20`)
			.all<ManagedRow>(),
		db
			.prepare(`SELECT ${managedFields} ${managedFrom}
			WHERE j.state IN ('completed','failed','canceled') ORDER BY j.updated_at DESC LIMIT 20`)
			.all<ManagedRow>(),
	]);
	return c.json(
		{
			active: active.results.map(managedJob),
			recent: recent.results.map(managedJob),
		},
		200,
		noStore,
	);
});
management.openapi(setPriority, async (c) => {
	if (!ready(c.env))
		return c.json(
			{
				error: { code: "UNAVAILABLE", message: "Generation is not configured" },
			},
			503,
		);
	const authStatus = await auth(c.req.raw, c.env);
	if (authStatus)
		return c.json(
			{
				error: {
					code: authStatus === 429 ? "RATE_LIMITED" : "UNAUTHORIZED",
					message: "Invalid credential or too many attempts",
				},
			},
			authStatus,
		);
	const db = c.env.JOB_DB!,
		id = c.req.valid("param").id;
	const existing = await getManaged(db, id);
	if (!existing || existing.account_upload) return c.json(jobNotFound, 404, noStore);
	if (existing.state !== "queued")
		return c.json(
			{
				error: {
					code: "NOT_QUEUED",
					message: "Only queued jobs can be prioritized",
				},
			},
			409,
		);
	const priority = c.req.valid("json").priority === "high" ? 1 : 0;
	const result = await db
		.prepare("UPDATE generation_jobs SET priority=?,updated_at=? WHERE id=? AND state='queued'")
		.bind(priority, now(), id)
		.run();
	if (!result.meta.changes)
		return c.json(
			{
				error: {
					code: "NOT_QUEUED",
					message: "Only queued jobs can be prioritized",
				},
			},
			409,
		);
	return c.json(managedJob((await getManaged(db, id))!), 200, noStore);
});

const internal = createOpenAPIApp<{ Bindings: Env }>();
internal.openapi(claim, async (c) => {
	if (!ready(c.env))
		return c.json(
			{
				error: { code: "UNAVAILABLE", message: "Generation is not configured" },
			},
			503,
		);
	const authStatus = await auth(c.req.raw, c.env, true);
	if (authStatus)
		return c.json(
			{
				error: {
					code: authStatus === 429 ? "RATE_LIMITED" : "UNAUTHORIZED",
					message: "Invalid credential or too many attempts",
				},
			},
			authStatus,
		);
	const db = c.env.JOB_DB!,
		timestamp = now();
	const { expressive, mandarin, documents, user_documents, articles, pdf_layout, english, job_id } =
		c.req.valid("json");
	await db
		.prepare(`UPDATE generation_jobs SET state='failed',stage='failed',error_code='LEASE_EXHAUSTED',lease_token=NULL,lease_until=NULL,updated_at=?
		WHERE state='running' AND lease_until<=? AND attempts>=3`)
		.bind(timestamp, timestamp)
		.run();
	const candidate = await db
		.prepare(`SELECT j.id,j.state,u.user_id FROM generation_jobs j JOIN source_books b ON b.source_id=j.source_id
		LEFT JOIN owner_uploads u ON u.source_id=j.source_id
		WHERE (
			(j.state='queued' AND (j.stage='resuming' OR j.attempts<3)) OR
			(j.state='running' AND j.lease_until<=? AND j.attempts<3
				AND (SELECT COUNT(*) FROM generation_starts WHERE day=?) < ${GLOBAL_DAILY_STARTS})
		)
		AND (j.mode='standard' OR ?=1) AND (b.language='en' OR ?=1)
		AND (j.source_id NOT LIKE 'ownerupload:%' OR CASE WHEN u.user_id IS NULL THEN ? ELSE ? END = 1)
		AND (u.format IS NOT 'pdf' OR ?=1)
		AND (u.user_id IS NULL OR json_extract(b.provenance,'$.article_version') IS NULL OR
			(?=1 AND u.visibility='private' AND json_extract(b.provenance,'$.article_version')=1
			 AND EXISTS(SELECT 1 FROM users WHERE id=u.user_id AND admin=1)))
		AND (j.state='queued' OR u.user_id IS NULL OR
			(SELECT COUNT(*) FROM generation_starts WHERE user_id=u.user_id AND day=?) < ${USER_DAILY_STARTS})
		AND (j.mode='expressive' OR b.language<>'en' OR ?=1)
		AND (? IS NULL OR j.id=?)
		ORDER BY CASE
			WHEN j.state='queued' AND j.stage='resuming' THEN 0
			WHEN j.state='running' THEN 1
			ELSE 2
		END,j.priority DESC,j.created_at LIMIT 1`)
		.bind(
			timestamp,
			timestamp.slice(0, 10),
			expressive ? 1 : 0,
			mandarin ? 1 : 0,
			documents ? 1 : 0,
			user_documents ? 1 : 0,
			pdf_layout ? 1 : 0,
			articles ? 1 : 0,
			timestamp.slice(0, 10),
			english ? 1 : 0,
			job_id ?? null,
			job_id ?? null,
		)
		.first<{ id: string; state: string; user_id: string | null }>();
	if (!candidate) return c.json({ job: null }, 200, noStore);
	const lease = crypto.randomUUID(),
		expiry = new Date(Date.now() + 120000).toISOString(),
		start = crypto.randomUUID();
	if (candidate.state === "running") {
		await db.batch([
			reservation(
				db,
				start,
				timestamp,
				"EXISTS(SELECT 1 FROM generation_jobs WHERE id=? AND state='running' AND lease_until<=? AND attempts<3)",
				[candidate.id, timestamp],
				candidate.user_id,
			),
			db
				.prepare(`UPDATE generation_jobs SET state='running',stage='download',attempts=attempts+1,start_id=?,lease_token=?,lease_until=?,updated_at=?
			WHERE id=? AND state='running' AND lease_until<=? AND attempts<3 AND EXISTS(SELECT 1 FROM generation_starts WHERE id=?)`)
				.bind(start, lease, expiry, timestamp, candidate.id, timestamp, start),
		]);
	} else {
		await db
			.prepare(`UPDATE generation_jobs SET state='running',stage='download',
			attempts=attempts+CASE WHEN stage='resuming' THEN 0 ELSE 1 END,
			lease_token=?,lease_until=?,updated_at=?
			WHERE id=? AND state='queued' AND (stage='resuming' OR attempts<3)`)
			.bind(lease, expiry, timestamp, candidate.id)
			.run();
	}
	const job = await db
		.prepare(
			`SELECT j.${fields.replaceAll(",", ",j.")},b.epub_url,b.title,b.author,b.language,b.provenance,b.epub_sha256,
			 EXISTS(SELECT 1 FROM owner_uploads u WHERE u.source_id=j.source_id AND u.format='pdf'
			   AND (u.user_id IS NULL OR EXISTS(SELECT 1 FROM users WHERE id=u.user_id AND admin=1))) AS pdf_review
			 FROM generation_jobs j JOIN source_books b ON b.source_id=j.source_id WHERE j.id=? AND j.lease_token=?`,
		)
		.bind(candidate.id, lease)
		.first<
			Row & {
				epub_url: string;
				title: string;
				author: string;
				language: "en" | "zh";
				provenance: string;
				pdf_review: number;
				epub_sha256: string | null;
			}
		>();
	return c.json(
		{
			job: job
				? {
						...job,
						provenance: JSON.parse(job.provenance) as Record<string, unknown>,
						pdf_review: job.pdf_review === 1,
						lease_token: lease,
					}
				: null,
		},
		200,
		noStore,
	);
});
internal.openapi(heartbeat, async (c) => {
	if (!ready(c.env))
		return c.json(
			{
				error: { code: "UNAVAILABLE", message: "Generation is not configured" },
			},
			503,
		);
	const authStatus = await auth(c.req.raw, c.env, true);
	if (authStatus)
		return c.json(
			{
				error: {
					code: authStatus === 429 ? "RATE_LIMITED" : "UNAUTHORIZED",
					message: "Invalid credential or too many attempts",
				},
			},
			authStatus,
		);
	const result = await c.env
		.JOB_DB!.prepare(
			`UPDATE generation_jobs SET lease_until=?,updated_at=? WHERE id=? AND lease_token=? AND state='running' AND lease_until>?`,
		)
		.bind(
			new Date(Date.now() + 120000).toISOString(),
			now(),
			c.req.valid("param").id,
			c.req.valid("json").lease_token,
			now(),
		)
		.run();
	return result.meta.changes
		? c.json({ ok: true as const }, 200, noStore)
		: c.json({ error: { code: "LEASE_LOST", message: "Lease expired" } }, 409);
});
internal.openapi(release, async (c) => {
	if (!ready(c.env))
		return c.json(
			{
				error: { code: "UNAVAILABLE", message: "Generation is not configured" },
			},
			503,
		);
	const authStatus = await auth(c.req.raw, c.env, true);
	if (authStatus)
		return c.json(
			{
				error: {
					code: authStatus === 429 ? "RATE_LIMITED" : "UNAUTHORIZED",
					message: "Invalid credential or too many attempts",
				},
			},
			authStatus,
		);
	const timestamp = now();
	const result = await c.env
		.JOB_DB!.prepare(`UPDATE generation_jobs SET state='queued',stage='resuming',lease_token=NULL,lease_until=NULL,updated_at=?
		WHERE id=? AND lease_token=? AND state='running' AND lease_until>?`)
		.bind(timestamp, c.req.valid("param").id, c.req.valid("json").lease_token, timestamp)
		.run();
	return result.meta.changes
		? c.json({ ok: true as const }, 200, noStore)
		: c.json({ error: { code: "LEASE_LOST", message: "Lease expired" } }, 409);
});
internal.openapi(progress, async (c) => {
	if (!ready(c.env))
		return c.json(
			{
				error: { code: "UNAVAILABLE", message: "Generation is not configured" },
			},
			503,
		);
	const authStatus = await auth(c.req.raw, c.env, true);
	if (authStatus)
		return c.json(
			{
				error: {
					code: authStatus === 429 ? "RATE_LIMITED" : "UNAUTHORIZED",
					message: "Invalid credential or too many attempts",
				},
			},
			authStatus,
		);
	const { lease_token, stage } = c.req.valid("json");
	const result = await c.env
		.JOB_DB!.prepare(
			`UPDATE generation_jobs SET stage=?,updated_at=? WHERE id=? AND lease_token=? AND state='running' AND lease_until>?`,
		)
		.bind(stage, now(), c.req.valid("param").id, lease_token, now())
		.run();
	return result.meta.changes
		? c.json({ ok: true as const }, 200, noStore)
		: c.json({ error: { code: "LEASE_LOST", message: "Lease expired" } }, 409);
});
internal.openapi(finish, async (c) => {
	if (!ready(c.env))
		return c.json(
			{
				error: { code: "UNAVAILABLE", message: "Generation is not configured" },
			},
			503,
		);
	const authStatus = await auth(c.req.raw, c.env, true);
	if (authStatus)
		return c.json(
			{
				error: {
					code: authStatus === 429 ? "RATE_LIMITED" : "UNAUTHORIZED",
					message: "Invalid credential or too many attempts",
				},
			},
			authStatus,
		);
	const db = c.env.JOB_DB!,
		id = c.req.valid("param").id,
		body = c.req.valid("json");
	const row = await get(db, id);
	const liveLease = () =>
		db
			.prepare(
				"SELECT 1 FROM generation_jobs WHERE id=? AND lease_token=? AND state='running' AND lease_until>?",
			)
			.bind(id, body.lease_token, now())
			.first();
	if (!row || row.state !== "running" || !(await liveLease()))
		return c.json({ error: { code: "LEASE_LOST", message: "Lease expired" } }, 409);
	const upload = await getAccountUpload(db, row.source_id);
	if (body.success && upload) {
		if (body.author_slug !== "user-book" || body.title_slug !== upload.id)
			return c.json(
				{
					error: {
						code: "WRONG_EDITION",
						message: "Published book does not match source edition",
					},
				},
				409,
			);
	} else if (body.success) {
		const source = await db
			.prepare("SELECT title,author FROM source_books WHERE source_id=?")
			.bind(row.source_id)
			.first<{ title: string; author: string }>();
		if (
			!source ||
			body.author_slug !== (slug(source.author) || "unknown") ||
			body.title_slug !== (await sourceTitleSlug(slug(source.title) || "untitled", row.source_id))
		)
			return c.json(
				{
					error: {
						code: "WRONG_EDITION",
						message: "Published book does not match source edition",
					},
				},
				409,
			);
	}
	if (
		body.success &&
		(!body.author_slug ||
			!body.title_slug ||
			!(await verifyPublished(c.env, row, body.author_slug, body.title_slug, !!upload)))
	)
		return c.json(
			{
				error: {
					code: "NOT_PUBLISHED",
					message: "Build is not fully published",
				},
			},
			409,
		);
	const publication =
		body.success && !upload
			? await preparePublishedBook(c.env, body.author_slug!, body.title_slug!, {
					id,
					token: body.lease_token,
				})
			: null;
	const indexError = {
		error: {
			code: "NOT_PUBLISHED",
			message: "Book could not be added to the published index",
		},
	};
	if (body.success && !upload && !publication) return c.json(indexError, 409);
	const timestamp = publication?.timestamp ?? now();
	const state = body.success ? "completed" : "failed";
	// Each write in the batch depends on the preceding write succeeding.
	const complete = db
		.prepare(`UPDATE generation_jobs SET state=?,stage=?,author_slug=?,title_slug=?,error_code=?,lease_token=NULL,lease_until=NULL,updated_at=?
		WHERE id=? AND state='running' AND lease_token=? AND lease_until>?
		${publication ? "AND changes()>0" : ""}`)
		.bind(
			state,
			state,
			upload && !body.success ? null : (body.author_slug ?? null),
			upload && !body.success ? null : (body.title_slug ?? null),
			body.success ? null : (body.error_code ?? "PIPELINE_FAILED"),
			timestamp,
			id,
			body.lease_token,
			timestamp,
		);
	const writes = publication ? [publication.statement, complete] : [complete];
	if (body.success)
		writes.push(
			db
				.prepare(
					"UPDATE source_books SET author_slug=?,title_slug=? WHERE source_id=? AND changes()>0",
				)
				.bind(body.author_slug!, body.title_slug!, row.source_id),
		);
	const results = await db.batch(writes);
	const update = results[publication ? 1 : 0];
	if (!update.meta.changes) {
		if (publication && (await liveLease())) return c.json(indexError, 409);
		return c.json({ error: { code: "LEASE_LOST", message: "Lease expired" } }, 409);
	}
	if (body.success && upload?.visibility === "public") {
		try {
			if (!(await syncPublishedBook(c.env, body.author_slug!, body.title_slug!)))
				console.warn("Completed document catalog sync needs reconciliation");
		} catch {
			console.warn("Completed document catalog sync needs reconciliation");
		}
	}
	return c.json(publicJob((await get(db, id))!, !!upload), 200, upload ? privateNoStore : noStore);
});
export { owner, management, internal };
