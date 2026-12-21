import { createRoute, z } from "@hono/zod-openapi";
import { createMiddleware } from "hono/factory";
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
const selectUploads = `SELECT u.id,u.source_id,b.title,b.author,b.language,u.format,u.created_at,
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

userUploads.openapi(create, async (c) => {
	const { db, userId } = c.var.uploadOwner;
	const { file, title, author, language, format, visibility, publish } = c.req.valid("form");
	if (file.size > MAX_DOCUMENT_BYTES) return c.json(tooLarge, 413);
	const bytes = new Uint8Array(await file.arrayBuffer());
	if (!isValidDocument(bytes, format))
		return c.json(
			{
				error: {
					code: "INVALID_DOCUMENT",
					message: "Use a text PDF, DOCX or nonempty UTF-8 TXT file",
				},
			},
			400,
		);

	const sha256 = await sha256Hex(bytes);
	const id = crypto.randomUUID();
	const source_id = `ownerupload:${id}`;
	const now = Date.now();
	const created_at = new Date(now).toISOString();
	const key = originalDocumentKey(id, format);
	const provenance = JSON.stringify({
		user_upload: true,
		visibility,
		upload_id: id,
		format,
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
					format,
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
});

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
