import { createRoute, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { ErrorSchema } from "../schemas/error";
import { BuildSchema, SlugSchema } from "../schemas/params";
import type { Env } from "../types";
import { createOpenAPIApp } from "../utils/openapi-app";
import { isUserBook } from "../utils/r2-keys";
import { browserSession, validCsrf } from "../utils/session";
import { SourceIdSchema } from "../utils/source-editions";

const MAX_BODY_BYTES = 2048;
const MAX_REVISION = Number.MAX_SAFE_INTEGER;
const noStore = { "Cache-Control": "private, no-store" };
const unauthorized = { error: { code: "UNAUTHORIZED", message: "Browser session required" } };
const unavailable = { error: { code: "UNAVAILABLE", message: "Reading progress is unavailable" } };
const invalid = { error: { code: "INVALID_PARAM", message: "Invalid reading progress" } };

function validTitleKey(key: string): boolean {
	if (/[^a-z0-9:/_-]/.test(key)) return false;
	if (key.startsWith("source/")) return SourceIdSchema.safeParse(key.slice(7)).success;
	if (key.startsWith("upload/")) return isUserBook("user-book", key.slice(7));
	const [type, author, title, extra] = key.split("/");
	return (
		type === "book" &&
		extra === undefined &&
		SlugSchema.safeParse(author).success &&
		SlugSchema.safeParse(title).success &&
		(author !== "user-book" || isUserBook(author, title))
	);
}

const TitleQuery = z
	.object({
		key: z.string().max(512).refine(validTitleKey, "Invalid title key").openapi({
			description: "A book/<author>/<title>, source/<sourceId>, or upload/<uuid> key",
			example: "book/lewis-carroll/alices-adventures-in-wonderland",
		}),
	})
	.strict();
const Position = z
	.object({
		section: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
		audioTime: z.number().min(0).max(Number.MAX_SAFE_INTEGER),
		scroll: z.number().min(0).max(1),
		rendition: SlugSchema.max(128)
			.refine((slug) => !/\s/.test(slug))
			.nullable(),
		build: BuildSchema.length(16).nullable(),
	})
	.strict();
const WriteProgress = Position.extend({
	revision: z
		.number()
		.int()
		.min(0)
		.max(MAX_REVISION - 1),
}).openapi("WriteReadingProgress");
const Progress = Position.extend({
	revision: z.number().int().min(1).max(MAX_REVISION),
	updatedAt: z.string().datetime(),
}).openapi("ReadingProgress");
type Progress = z.infer<typeof Progress>;

const error = (description: string) => ({
	description,
	content: { "application/json": { schema: ErrorSchema } },
});
const commonErrors = {
	400: error("Invalid title key or request"),
	401: error("A valid same-origin browser session is required"),
	503: error("Reading progress is unavailable"),
};
const read = createRoute({
	method: "get",
	path: "/",
	tags: ["reading-progress"],
	summary: "Read the signed-in user's position for a title",
	request: {
		query: TitleQuery,
		headers: z.object({ "x-csrf-token": z.string().optional() }),
	},
	responses: {
		200: {
			description: "Saved position, or null before the first save",
			content: { "application/json": { schema: z.object({ progress: Progress.nullable() }) } },
		},
		...commonErrors,
	},
});
const write = createRoute({
	method: "put",
	path: "/",
	tags: ["reading-progress"],
	summary: "Save a position if its revision matches",
	request: {
		query: TitleQuery,
		headers: z.object({ "x-csrf-token": z.string() }),
		body: {
			required: true,
			content: { "application/json": { schema: WriteProgress } },
		},
	},
	responses: {
		200: {
			description: "Saved position with its new revision",
			content: { "application/json": { schema: z.object({ progress: Progress }) } },
		},
		...commonErrors,
		409: error("The position changed. Read the latest revision before saving again"),
		413: error("The request body exceeds 2048 bytes"),
	},
});

const columns =
	"revision, section, audio_time AS audioTime, scroll, rendition, build, updated_at AS updatedAt";
const app = createOpenAPIApp<{
	Bindings: Env;
	Variables: { db: D1Database; userId: string };
}>();

app.use("*", async (c, next) => {
	c.header("Cache-Control", noStore["Cache-Control"]);
	const db = c.env.JOB_DB;
	if (!db) return c.json(unavailable, 503);
	const session = await browserSession(c.req.raw, c.env).catch(() => undefined);
	if (session === undefined) return c.json(unavailable, 503);
	if (!session) return c.json(unauthorized, 401);
	if (
		c.req.method === "GET" &&
		c.req.header("X-CSRF-Token") !== undefined &&
		!(await validCsrf(c.req.raw, session.csrf))
	) {
		return c.json(unauthorized, 401);
	}
	c.set("db", db);
	c.set("userId", session.user.id);
	await next();
});

const limitBody = bodyLimit({
	maxSize: MAX_BODY_BYTES,
	onError: (c) =>
		c.json({ error: { code: "TOO_LARGE", message: "Reading progress exceeds 2048 bytes" } }, 413),
});
app.use("*", (c, next) => (c.req.method === "PUT" ? limitBody(c, next) : next()));

app.onError((err, c) => {
	if (err instanceof HTTPException && err.status === 400) return c.json(invalid, 400, noStore);
	throw err;
});

app.openapi(read, async (c) => {
	const { db, userId } = c.var;
	const { key } = c.req.valid("query");
	const progress = await db
		.prepare(`SELECT ${columns} FROM reading_progress WHERE user_id = ? AND title_key = ?`)
		.bind(userId, key)
		.first<Progress>()
		.catch(() => undefined);
	if (progress === undefined) return c.json(unavailable, 503);
	return c.json({ progress }, 200);
});

app.openapi(write, async (c) => {
	const { db, userId } = c.var;
	const { key } = c.req.valid("query");
	const { revision, section, audioTime, scroll, rendition, build } = c.req.valid("json");
	const published = key.startsWith("book/");
	if (
		published
			? rendition === null || build === null
			: rendition !== null || build !== null || audioTime !== 0
	) {
		return c.json(invalid, 400);
	}
	const updatedAt = new Date().toISOString();
	const values = [section, audioTime, scroll, rendition, build, updatedAt, userId, key];
	// Each statement checks the revision and returns the saved row atomically.
	const statement =
		revision === 0
			? db
					.prepare(`INSERT INTO reading_progress
			(section, audio_time, scroll, rendition, build, updated_at, user_id, title_key, revision)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
			ON CONFLICT(user_id, title_key) DO NOTHING RETURNING ${columns}`)
					.bind(...values)
			: db
					.prepare(`UPDATE reading_progress SET section = ?, audio_time = ?, scroll = ?,
			rendition = ?, build = ?, updated_at = ?, revision = revision + 1
			WHERE user_id = ? AND title_key = ? AND revision = ? RETURNING ${columns}`)
					.bind(...values, revision);
	const progress = await statement.first<Progress>().catch(() => undefined);
	if (progress === undefined) return c.json(unavailable, 503);
	if (!progress) {
		return c.json({ error: { code: "STALE_REVISION", message: "Reading progress changed" } }, 409);
	}
	return c.json({ progress }, 200);
});

export default app;
