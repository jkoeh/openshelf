import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import {
	ARTICLE_VERSION,
	ArticleCapture,
	MAX_ARTICLE_BYTES,
	articleJsonIssue,
} from "../schemas/article";
import { ErrorSchema } from "../schemas/error";
import type { Env } from "../types";
import { createOpenAPIApp } from "../utils/openapi-app";
import { sessionUser } from "../utils/session";
import {
	DocumentMeta,
	MAX_DOCUMENT_BYTES,
	OwnerUpload,
	UploadId,
	isValidDocument,
	originalDocumentKey,
	readBoundedBytes,
	readingEpubKey,
	sha256Hex,
} from "./owner-uploads";

const MAX_MULTIPART_BYTES = MAX_DOCUMENT_BYTES + 64 * 1024;
const MAX_DAILY_UPLOADS = 10;
const MAX_STORED_BYTES = 256 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const privateNoStore = { "Cache-Control": "private, no-store" };
const error = { description: "Error", content: { "application/json": { schema: ErrorSchema } } };
const notFound = { error: { code: "NOT_FOUND", message: "Document not found" } };
const signIn = { error: { code: "UNAUTHORIZED", message: "Sign-in required" } };
const unavailable = { error: { code: "UNAVAILABLE", message: "Document uploads are unavailable" } };
const tooLarge = { error: { code: "TOO_LARGE", message: "Documents must be at most 16 MiB" } };
const Visibility = z.enum(["private", "public"]);
const UserUpload = OwnerUpload.extend({
	format: OwnerUpload.shape.format.or(z.literal("article")),
	visibility: Visibility,
	reading_ready: z.boolean(),
	job_id: z.string().nullable(),
});
const ImportForm = DocumentMeta.extend({
	file: z
		.custom<File>((value) => value instanceof File)
		.openapi({ type: "string", format: "binary" }),
	visibility: Visibility.default("private"),
	rights: z.literal("yes"),
	publish: z.literal("yes").optional(),
})
	.strict()
	.refine(({ visibility, publish }) => (visibility === "public") === (publish === "yes"), {
		message: "Publication acknowledgment is required for public imports",
		path: ["publish"],
	});
type Row = Omit<z.infer<typeof UserUpload>, "reading_ready"> & { reading_ready: 0 | 1 };
const selectUploads = `SELECT u.id,u.source_id,b.title,b.author,b.language,
	CASE WHEN u.format='txt' AND u.visibility='private' AND json_valid(b.provenance) THEN
		CASE WHEN json_extract(b.provenance,'$.article_version')=${ARTICLE_VERSION}
			AND json_extract(b.provenance,'$.format')='article' THEN 'article' ELSE u.format END
	ELSE u.format END AS format,u.created_at,
	b.author_slug,b.title_slug,u.visibility,(u.reading_sha256 IS NOT NULL) AS reading_ready,
	(SELECT j.id FROM generation_jobs j WHERE j.source_id=u.source_id AND j.stage<>'deleted'
	 ORDER BY j.created_at DESC,j.id DESC LIMIT 1) AS job_id
	FROM owner_uploads u JOIN source_books b ON b.source_id=u.source_id WHERE u.user_id=?`;
const serialize = (row: Row) => ({ ...row, reading_ready: row.reading_ready === 1 });

type UploadEnv = { Bindings: Env; Variables: { uploadOwner: { userId: string; db: D1Database } } };
const userUploads = createOpenAPIApp<UploadEnv>();
userUploads.use("*", async (c, next) => {
	c.header("Cache-Control", privateNoStore["Cache-Control"]);
	await next();
});

const authorizedForm = createMiddleware<UploadEnv>(async (c, next) => {
	const db = c.env.JOB_DB;
	if (!db) return c.json(unavailable, 503);
	const user = await sessionUser(c.req.raw, c.env);
	if (!user) return c.json(signIn, 401);
	c.set("uploadOwner", { userId: user.id, db });

	const type = c.req.header("Content-Type") ?? "";
	const body = c.req.raw.body;
	if (!body || !/^multipart\/form-data\s*;/i.test(type))
		return c.json({ error: { code: "INVALID_PARAM", message: "An upload form is required" } }, 400);
	if (Number(c.req.header("Content-Length")) > MAX_MULTIPART_BYTES) return c.json(tooLarge, 413);
	let size = 0;
	const bounded = body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				size += chunk.byteLength;
				if (size > MAX_MULTIPART_BYTES) {
					controller.error(new Error("Multipart upload is too large"));
				} else {
					controller.enqueue(chunk);
				}
			},
		}),
	);
	try {
		c.req.bodyCache.formData = await new Response(bounded, {
			headers: { "Content-Type": type },
		}).formData();
	} catch {
		if (size > MAX_MULTIPART_BYTES) return c.json(tooLarge, 413);
		return c.json({ error: { code: "INVALID_PARAM", message: "Invalid upload form" } }, 400);
	}
	await next();
});

const ownerSignIn = { error: { code: "UNAUTHORIZED", message: "Owner browser sign-in required" } };
const articleTooLarge = { error: { code: "TOO_LARGE", message: "Articles must be at most 1 MiB" } };
const invalidArticle = (message: string) => ({ error: { code: "INVALID_ARTICLE", message } });

const authorizedArticle = createMiddleware<UploadEnv>(async (c, next) => {
	const db = c.env.JOB_DB;
	if (!db) return c.json(unavailable, 503);
	const user = await sessionUser(c.req.raw, c.env).catch(() => undefined);
	if (user === undefined) return c.json(unavailable, 503);
	if (!user?.admin) return c.json(ownerSignIn, 401);
	c.set("uploadOwner", { userId: user.id, db });

	if (c.req.header("X-Article-Consent") !== "yes") {
		return c.json(invalidArticle("Personal-use processing consent is required"), 400);
	}
	const contentType = c.req.header("Content-Type") ?? "";
	const encoding = c.req.header("Content-Encoding")?.toLowerCase();
	if (
		!/^application\/json(?:;\s*charset=(?:utf-8|"utf-8"))?$/iu.test(contentType) ||
		(encoding !== undefined && encoding !== "identity")
	) {
		return c.json(invalidArticle("An uncompressed UTF-8 JSON body is required"), 400);
	}
	try {
		const bytes = await readBoundedBytes(c.req.raw, MAX_ARTICLE_BYTES);
		if (!bytes) return c.json(articleTooLarge, 413);
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
		const issue = articleJsonIssue(text);
		if (issue) return c.json(invalidArticle(issue), 400);
		JSON.parse(text); // Keep syntax errors in the article route's safe error response.
		c.req.raw = new Request(c.req.raw, { body: text });
	} catch {
		return c.json(invalidArticle("Invalid article JSON"), 400);
	}
	await next();
});

const create = createRoute({
	method: "post",
	path: "/",
	tags: ["uploads"],
	summary: "Save a document for the signed-in account",
	middleware: authorizedForm,
	request: { body: { required: true, content: { "multipart/form-data": { schema: ImportForm } } } },
	responses: {
		201: { description: "Saved upload", content: { "application/json": { schema: UserUpload } } },
		400: error,
		401: error,
		413: error,
		429: error,
		503: error,
	},
});
const createArticle = createRoute({
	method: "post",
	path: "/articles",
	tags: ["uploads"],
	summary: "Save a reviewed article privately for the signed-in owner",
	description:
		"Requires a same-origin owner session. The UTF-8 request is limited to 1 MiB and the capture to 200,000 UTF-16 units. Request generation separately after saving.",
	middleware: authorizedArticle,
	request: {
		headers: z.object({ "x-article-consent": z.literal("yes"), "x-csrf-token": z.string() }),
		body: { required: true, content: { "application/json": { schema: ArticleCapture } } },
	},
	responses: {
		201: {
			description: "Saved private article",
			content: { "application/json": { schema: UserUpload } },
		},
		400: error,
		401: error,
		413: error,
		429: error,
		503: error,
	},
});
const list = createRoute({
	method: "get",
	path: "/",
	tags: ["uploads"],
	summary: "List the signed-in account's uploads",
	request: {
		query: z.object({
			offset: z.coerce.number().int().min(0).max(10_000_000).default(0),
			limit: z.coerce.number().int().min(1).max(50).default(30),
		}),
	},
	responses: {
		200: {
			description: "Upload page",
			content: {
				"application/json": {
					schema: z.object({
						uploads: z.array(UserUpload),
						next_offset: z.number().int().nullable(),
					}),
				},
			},
		},
		400: error,
		401: error,
		503: error,
	},
});
const detail = createRoute({
	method: "get",
	path: "/{id}",
	tags: ["uploads"],
	summary: "Get the signed-in account's import",
	request: { params: UploadId },
	responses: {
		200: { description: "Upload", content: { "application/json": { schema: UserUpload } } },
		400: error,
		404: error,
		503: error,
	},
});
const reading = createRoute({
	method: "get",
	path: "/{id}/reading",
	tags: ["uploads"],
	summary: "Get the signed-in account's reading EPUB",
	request: { params: UploadId },
	responses: {
		200: {
			description: "Reading EPUB",
			content: { "application/epub+zip": { schema: { type: "string", format: "binary" } } },
		},
		400: error,
		404: error,
		503: error,
	},
});

type UploadInput = Pick<
	z.infer<typeof UserUpload>,
	"title" | "author" | "language" | "format" | "visibility"
> & {
	bytes: Uint8Array<ArrayBuffer>;
	publish?: "yes";
};

async function saveUpload(c: Context<UploadEnv>, input: UploadInput) {
	const { db, userId } = c.var.uploadOwner;
	const { bytes, title, author, language, format, visibility, publish } = input;
	const storedFormat = format === "article" ? "txt" : format;
	const sha256 = await sha256Hex(bytes);
	const id = crypto.randomUUID();
	const source_id = `ownerupload:${id}`;
	const now = Date.now();
	const created_at = new Date(now).toISOString();
	const key = originalDocumentKey(id, storedFormat);
	const provenance = JSON.stringify({
		user_upload: true,
		visibility,
		upload_id: id,
		format,
		...(format === "article" ? { article_version: ARTICLE_VERSION } : {}),
		sha256,
		rights_acknowledged: true,
		public_publication_acknowledged: publish === "yes",
	});

	try {
		await c.env.R2_BUCKET.put(key, bytes, {
			httpMetadata: { contentType: "application/octet-stream" },
			customMetadata: { sha256 },
		});
		const [, upload] = await db.batch([
			db
				.prepare(
					`INSERT INTO source_books(source_id,title,author,epub_url,updated_at,language,provenance)
				 SELECT ?,?,?,?,?,?,?
				 WHERE (SELECT COUNT(*) FROM owner_uploads WHERE user_id=? AND created_at>?)<?
				 AND (SELECT COALESCE(SUM(byte_size),0) FROM owner_uploads WHERE user_id=?) + ?<=?`,
				)
				.bind(
					source_id,
					title,
					author,
					`https://openshelf.invalid/owner-uploads/${id}`,
					created_at,
					language,
					provenance,
					userId,
					new Date(now - DAY_MS).toISOString(),
					MAX_DAILY_UPLOADS,
					userId,
					bytes.length,
					MAX_STORED_BYTES,
				),
			db
				.prepare(
					`INSERT INTO owner_uploads(id,source_id,format,sha256,byte_size,created_at,user_id,visibility)
				 SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM source_books WHERE source_id=?)`,
				)
				.bind(
					id,
					source_id,
					storedFormat,
					sha256,
					bytes.length,
					created_at,
					userId,
					visibility,
					source_id,
				),
		]);
		if (!upload.meta.changes) {
			await c.env.R2_BUCKET.delete(key);
			return c.json({ error: { code: "LIMIT_REACHED", message: "Upload limit reached" } }, 429);
		}
	} catch {
		// Check for a committed row before removing bytes after an ambiguous storage failure.
		const saved = await db
			.prepare("SELECT 1 FROM owner_uploads WHERE id=?")
			.bind(id)
			.first()
			.catch(() => undefined);
		if (saved === null) await c.env.R2_BUCKET.delete(key).catch(() => undefined);
		if (!saved) return c.json(unavailable, 503);
	}
	return c.json(
		{
			id,
			source_id,
			title,
			author,
			language,
			format,
			created_at,
			visibility,
			reading_ready: false,
			author_slug: null,
			title_slug: null,
			job_id: null,
		},
		201,
	);
}

userUploads.openapi(create, async (c) => {
	const { file, ...meta } = c.req.valid("form");
	if (file.size > MAX_DOCUMENT_BYTES) return c.json(tooLarge, 413);
	const bytes = new Uint8Array(await file.arrayBuffer());
	if (!isValidDocument(bytes, meta.format))
		return c.json(
			{
				error: {
					code: "INVALID_DOCUMENT",
					message: "Use a text PDF, DOCX or nonempty UTF-8 TXT file",
				},
			},
			400,
		);
	return saveUpload(c, { ...meta, bytes });
});

userUploads.openapi(
	createArticle,
	async (c) => {
		const capture = c.req.valid("json");
		const bytes = new Uint8Array(
			new TextEncoder().encode(
				JSON.stringify({
					...capture,
					captured_at: new Date(capture.captured_at).toISOString(),
				}),
			),
		);
		return saveUpload(c, {
			bytes,
			title: capture.title,
			author: capture.author ?? (capture.language === "zh" ? "作者不详" : "Unknown author"),
			language: capture.language,
			format: "article",
			visibility: "private",
		});
	},
	(result, c) => {
		if (result.success) return;
		const issue = result.error.issues[0];
		const field = issue?.path.join(".") || "article";
		const message = issue?.code === "custom" ? issue.message : "Invalid or unexpected value";
		return c.json(invalidArticle(`${field}: ${message}`), 400);
	},
);

userUploads.openapi(list, async (c) => {
	const db = c.env.JOB_DB;
	if (!db) return c.json(unavailable, 503);
	const user = await sessionUser(c.req.raw, c.env);
	if (!user) return c.json(signIn, 401);
	const { limit, offset } = c.req.valid("query");
	const { results } = await db
		.prepare(`${selectUploads} ORDER BY u.created_at DESC,u.id DESC LIMIT ? OFFSET ?`)
		.bind(user.id, limit + 1, offset)
		.all<Row>();
	return c.json(
		{
			uploads: results.slice(0, limit).map(serialize),
			next_offset: results.length > limit ? offset + limit : null,
		},
		200,
	);
});

userUploads.openapi(detail, async (c) => {
	const db = c.env.JOB_DB;
	if (!db) return c.json(unavailable, 503);
	const user = await sessionUser(c.req.raw, c.env);
	if (!user) return c.json(notFound, 404);
	const row = await db
		.prepare(`${selectUploads} AND u.id=?`)
		.bind(user.id, c.req.valid("param").id)
		.first<Row>();
	return row ? c.json(serialize(row), 200) : c.json(notFound, 404);
});

userUploads.openapi(reading, async (c) => {
	const db = c.env.JOB_DB;
	if (!db) return c.json(unavailable, 503);
	const user = await sessionUser(c.req.raw, c.env);
	if (!user) return c.json(notFound, 404);
	const { id } = c.req.valid("param");
	const row = await db
		.prepare("SELECT reading_sha256 FROM owner_uploads WHERE id=? AND user_id=?")
		.bind(id, user.id)
		.first<{ reading_sha256: string | null }>();
	if (!row?.reading_sha256) return c.json(notFound, 404);
	const object = await c.env.R2_BUCKET.get(readingEpubKey(id));
	if (!object || object.customMetadata?.sha256 !== row.reading_sha256) return c.json(notFound, 404);
	return new Response(object.body, {
		headers: {
			...privateNoStore,
			"Content-Type": "application/epub+zip",
			"Content-Length": String(object.size),
			"Content-Disposition": 'attachment; filename="book.epub"',
			"X-Content-Type-Options": "nosniff",
		},
	});
});

export { userUploads };
