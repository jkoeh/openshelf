import { createMiddleware } from "hono/factory";
import type { Env } from "../types";
import { isUserBook } from "../utils/r2-keys";
import { sessionUser } from "../utils/session";

// A private import can have fully uploaded R2 objects before a leased finish.
// Only the D1 publication pointer and completed job make those bytes readable.
export const bookAccess = createMiddleware<{ Bindings: Env }, "/api/v1/books/:author/:title/*">(
	async (c, next) => {
		const { author, title } = c.req.param();
		if (!isUserBook(author, title)) return next();
		const unavailable = () =>
			c.json({ error: { code: "NOT_FOUND", message: "Book not found" } }, 404, {
				"Cache-Control": "private, no-store",
			});
		if (!c.env.JOB_DB || !["GET", "HEAD"].includes(c.req.method)) return unavailable();
		const row = await c.env.JOB_DB.prepare(
			`SELECT u.user_id, u.visibility, j.build_id, s.language
		 FROM owner_uploads u JOIN source_books s ON s.source_id=u.source_id
		 JOIN generation_jobs j ON j.source_id=u.source_id
		 WHERE u.id=? AND u.user_id IS NOT NULL AND j.state='completed'
		 AND s.author_slug='user-book' AND s.title_slug=u.id
		 AND j.author_slug=s.author_slug AND j.title_slug=s.title_slug`,
		)
			.bind(title)
			.first<{ user_id: string; visibility: string; build_id: string; language: string }>();
		if (
			!row ||
			(row.visibility !== "public" && (await sessionUser(c.req.raw, c.env))?.id !== row.user_id)
		)
			return unavailable();
		const rendition = row.language === "zh" ? "qwen3-serena" : "kokoro-af-heart";
		if (
			(c.req.query("build") ?? row.build_id) !== row.build_id ||
			(c.req.query("rendition") ?? rendition) !== rendition
		)
			return unavailable();
		await next();
		c.header("Cache-Control", "private, no-store");
		if (row.visibility === "private") c.header("Cross-Origin-Resource-Policy", "same-origin");
	},
);
