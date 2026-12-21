import { createRoute, z } from "@hono/zod-openapi";
import { ErrorSchema } from "../schemas/error";
import type { Env } from "../types";
import { adminCredentialStatus } from "../utils/google-admin";
import { credentialStatus, noStore } from "../utils/job-auth";
import { createOpenAPIApp } from "../utils/openapi-app";

export const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;
const MAX_READING_BYTES = 32 * 1024 * 1024;
const MAX_TEXT_LENGTH = 2_000_000;
const Format = z.enum(["pdf", "docx", "txt"]);
export const OwnerUpload = z.object({
	id: z.string().uuid(),
	source_id: z.string(),
	title: z.string(),
	author: z.string(),
	language: z.enum(["en", "zh"]),
	format: Format,
	created_at: z.string(),
	author_slug: z.string().nullable().optional(),
	title_slug: z.string().nullable().optional(),
	job_id: z.string().nullable().optional(),
});
export const DocumentMeta = z.object({
	title: z
		.string()
		.trim()
		.min(1)
		.max(300)
		.regex(/^[^\p{Cc}]+$/u),
	author: z
		.string()
		.trim()
		.min(1)
		.max(200)
		.regex(/^[^\p{Cc}]+$/u),
	language: z.enum(["en", "zh"]),
	format: Format,
});
const Meta = DocumentMeta.extend({ publish: z.literal("yes") });
export const UploadId = z.object({ id: z.string().uuid() });
const error = { description: "Error", content: { "application/json": { schema: ErrorSchema } } };
const owner = createOpenAPIApp<{ Bindings: Env }>();
const internal = createOpenAPIApp<{ Bindings: Env }>();
const create = createRoute({
	method: "post",
	path: "/",
	tags: ["owner-documents"],
	summary: "Owner uploads a document with rights and public-publication acknowledgement",
	request: {
		query: Meta,
		body: {
			content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } },
		},
	},
	responses: {
		201: {
			description: "Uploaded; request generation separately",
			content: { "application/json": { schema: OwnerUpload } },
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
	tags: ["owner-documents"],
	summary: "Owner lists the latest 30 document uploads",
	responses: {
		200: {
			description: "Uploads",
			content: { "application/json": { schema: z.object({ uploads: z.array(OwnerUpload) }) } },
		},
		401: error,
		429: error,
		503: error,
	},
});
const download = createRoute({
	method: "get",
	path: "/{id}",
	tags: ["owner-documents-internal"],
	summary: "PC downloads the immutable original, with a current job lease for account uploads",
	request: { params: UploadId, headers: z.object({ "x-lease-token": z.string().optional() }) },
	responses: {
		200: {
			description: "Original document bytes",
			content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } },
		},
		400: error,
		401: error,
		404: error,
		429: error,
		503: error,
	},
});
const saveReading = createRoute({
	method: "put",
	path: "/{id}/reading",
	tags: ["owner-documents-internal"],
	summary: "PC stores the validated reading EPUB using the account upload's current job lease",
	request: {
		params: UploadId,
		headers: z.object({ "x-lease-token": z.string().uuid().optional() }),
		body: {
			required: true,
			content: { "application/epub+zip": { schema: { type: "string", format: "binary" } } },
		},
	},
	responses: {
		200: {
			description: "Reading EPUB ready",
			content: { "application/json": { schema: z.object({ reading_ready: z.literal(true) }) } },
		},
		400: error,
		401: error,
		404: error,
		409: error,
		413: error,
		429: error,
		503: error,
	},
});

export async function readBoundedBytes(request: Request, maxBytes: number) {
	const length = Number(request.headers.get("Content-Length"));
	if (length > maxBytes) return null;
	const reader = request.body?.getReader();
	if (!reader) return new Uint8Array(0);
	const declared = Number.isInteger(length) && length > 0 ? new Uint8Array(length) : null;
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > maxBytes || (declared && size > declared.length)) {
				await reader.cancel();
				return null;
			}
			if (declared) declared.set(value, size - value.byteLength);
			else chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	if (declared) return declared.subarray(0, size);
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.length;
	}
	return bytes;
}

function isZip(bytes: Uint8Array) {
	return bytes[0] === 80 && bytes[1] === 75 && bytes[2] === 3 && bytes[3] === 4;
}

export function isValidDocument(bytes: Uint8Array, format: z.infer<typeof Format>) {
	if (bytes.length === 0) return false;
	if (format === "pdf") return new TextDecoder().decode(bytes.subarray(0, 5)) === "%PDF-";
	if (format === "docx") return isZip(bytes);
	// Three UTF-8 bytes per UTF-16 code unit, plus a possible UTF-8 BOM.
	if (bytes.length > 3 * MAX_TEXT_LENGTH + 3) return false;
	try {
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
		return text.length <= MAX_TEXT_LENGTH && !!text.trim() && !text.includes("\0");
	} catch {
		return false;
	}
}

export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>) {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function originalDocumentKey(id: string, format: string) {
	return `owner-uploads/${id}/original.${format}`;
}

export function readingEpubKey(id: string) {
	return `user-books/${id}/reading.epub`;
}

const leaseGuard = `EXISTS(SELECT 1 FROM generation_jobs j WHERE j.source_id=owner_uploads.source_id
	AND j.state='running' AND j.lease_token=? AND j.lease_until>?)`;
const activeUpload = `SELECT 1 FROM owner_uploads WHERE id=? AND user_id IS NOT NULL AND ${leaseGuard}`;
owner.openapi(create, async (c) => {
	if (!c.env.JOB_DB)
		return c.json(
			{ error: { code: "UNAVAILABLE", message: "Document uploads are not configured" } },
			503,
		);
	const auth = await adminCredentialStatus(c.req.raw, c.env);
	if (auth)
		return c.json({ error: { code: "UNAUTHORIZED", message: "Owner sign-in required" } }, auth);
	const meta = c.req.valid("query");
	const bytes = await readBoundedBytes(c.req.raw, MAX_DOCUMENT_BYTES);
	if (!bytes)
		return c.json(
			{ error: { code: "TOO_LARGE", message: "Documents must be at most 16 MiB" } },
			413,
		);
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
	const sha256 = await sha256Hex(bytes);
	const id = crypto.randomUUID();
	const source_id = `ownerupload:${id}`;
	const created_at = new Date().toISOString();
	const key = originalDocumentKey(id, meta.format);
	await c.env.R2_BUCKET.put(key, bytes, {
		httpMetadata: { contentType: "application/octet-stream" },
		customMetadata: { sha256 },
	});
	try {
		await c.env.JOB_DB.batch([
			c.env.JOB_DB.prepare(
				"INSERT INTO source_books(source_id,title,author,epub_url,updated_at,language,provenance) VALUES(?,?,?,?,?,?,?)",
			).bind(
				source_id,
				meta.title,
				meta.author,
				`https://openshelf.invalid/owner-uploads/${id}`,
				created_at,
				meta.language,
				JSON.stringify({
					upload_id: id,
					format: meta.format,
					sha256,
					rights_acknowledged: true,
					public_publication_acknowledged: true,
				}),
			),
			c.env.JOB_DB.prepare(
				"INSERT INTO owner_uploads(id,source_id,format,sha256,byte_size,created_at,visibility) VALUES(?,?,?,?,?,?,'public')",
			).bind(id, source_id, meta.format, sha256, bytes.length, created_at),
		]);
	} catch (exc) {
		await c.env.R2_BUCKET.delete(key);
		throw exc;
	}
	return c.json(
		{
			id,
			source_id,
			title: meta.title,
			author: meta.author,
			language: meta.language,
			format: meta.format,
			created_at,
		},
		201,
		noStore,
	);
});
owner.openapi(list, async (c) => {
	if (!c.env.JOB_DB)
		return c.json(
			{ error: { code: "UNAVAILABLE", message: "Document uploads are not configured" } },
			503,
		);
	const auth = await adminCredentialStatus(c.req.raw, c.env);
	if (auth)
		return c.json({ error: { code: "UNAUTHORIZED", message: "Owner sign-in required" } }, auth);
	const result = await c.env.JOB_DB.prepare(
		"SELECT u.id,u.source_id,b.title,b.author,b.language,u.format,u.created_at,b.author_slug,b.title_slug,(SELECT j.id FROM generation_jobs j WHERE j.source_id=u.source_id AND j.stage<>'deleted' ORDER BY j.created_at DESC LIMIT 1) AS job_id FROM owner_uploads u JOIN source_books b ON b.source_id=u.source_id WHERE u.user_id IS NULL ORDER BY u.created_at DESC LIMIT 30",
	).all<z.infer<typeof OwnerUpload>>();
	return c.json({ uploads: result.results }, 200, noStore);
});
internal.openapi(download, async (c) => {
	if (!c.env.JOB_DB)
		return c.json(
			{ error: { code: "UNAVAILABLE", message: "Document uploads are not configured" } },
			503,
		);
	const auth = await credentialStatus(c.req.raw, c.env, c.env.PC_TOKEN);
	if (auth)
		return c.json({ error: { code: "UNAUTHORIZED", message: "PC credential required" } }, auth);
	const { id } = c.req.valid("param");
	const lease = c.req.header("X-Lease-Token") ?? "";
	const row = await c.env.JOB_DB.prepare(
		`SELECT format FROM owner_uploads WHERE id=? AND (user_id IS NULL OR ${leaseGuard})`,
	)
		.bind(id, lease, new Date().toISOString())
		.first<{ format: string }>();
	const object = row ? await c.env.R2_BUCKET.get(originalDocumentKey(id, row.format)) : null;
	if (!object)
		return c.json({ error: { code: "NOT_FOUND", message: "Document not found" } }, 404, noStore);
	return new Response(object.body, {
		headers: {
			"Content-Type": "application/octet-stream",
			"Content-Length": String(object.size),
			...noStore,
		},
	});
});
internal.openapi(saveReading, async (c) => {
	const db = c.env.JOB_DB;
	if (!db)
		return c.json(
			{ error: { code: "UNAVAILABLE", message: "Document uploads are not configured" } },
			503,
			noStore,
		);
	const auth = await credentialStatus(c.req.raw, c.env, c.env.PC_TOKEN);
	if (auth)
		return c.json(
			{ error: { code: "UNAUTHORIZED", message: "PC credential required" } },
			auth,
			noStore,
		);

	const { id } = c.req.valid("param");
	const lease = c.req.valid("header")["x-lease-token"] ?? "";
	if (!(await db.prepare(activeUpload).bind(id, lease, new Date().toISOString()).first()))
		return c.json({ error: { code: "NOT_FOUND", message: "Document not found" } }, 404, noStore);

	if (c.req.header("Content-Type") !== "application/epub+zip")
		return c.json(
			{ error: { code: "INVALID_EPUB", message: "An EPUB body is required" } },
			400,
			noStore,
		);
	const bytes = await readBoundedBytes(c.req.raw, MAX_READING_BYTES);
	if (!bytes)
		return c.json(
			{ error: { code: "TOO_LARGE", message: "Reading EPUBs must be at most 32 MiB" } },
			413,
			noStore,
		);
	if (!isZip(bytes))
		return c.json(
			{ error: { code: "INVALID_EPUB", message: "EPUB ZIP data is required" } },
			400,
			noStore,
		);
	const sha256 = await sha256Hex(bytes);
	if (!(await db.prepare(activeUpload).bind(id, lease, new Date().toISOString()).first()))
		return c.json({ error: { code: "LEASE_LOST", message: "Lease expired" } }, 409, noStore);

	const key = readingEpubKey(id);
	const stored = await c.env.R2_BUCKET.put(key, bytes, {
		httpMetadata: { contentType: "application/epub+zip" },
		customMetadata: { sha256 },
		onlyIf: { etagDoesNotMatch: "*" },
	});
	if (!stored && (await c.env.R2_BUCKET.head(key))?.customMetadata?.sha256 !== sha256)
		return c.json(
			{ error: { code: "READING_CONFLICT", message: "A different reading copy already exists" } },
			409,
			noStore,
		);
	const result = await db
		.prepare(
			`UPDATE owner_uploads SET reading_sha256=? WHERE id=? AND user_id IS NOT NULL
			AND (reading_sha256 IS NULL OR reading_sha256=?) AND ${leaseGuard}`,
		)
		.bind(sha256, id, sha256, lease, new Date().toISOString())
		.run();
	if (!result.meta.changes)
		return c.json({ error: { code: "LEASE_LOST", message: "Lease expired" } }, 409, noStore);
	return c.json({ reading_ready: true as const }, 200, noStore);
});
export { owner, internal };
