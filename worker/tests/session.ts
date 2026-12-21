import { createHash, randomBytes } from "node:crypto";
import type { D1Database } from "@cloudflare/workers-types";

export async function seedSession(
	db: D1Database,
	options: { id?: string; email?: string; admin?: boolean; origin?: string } = {},
) {
	const id = options.id ?? crypto.randomUUID();
	const email = options.email ?? `${id}@example.com`;
	const token = randomBytes(32).toString("hex");
	const tokenHash = createHash("sha256").update(token).digest("hex");
	const csrf = createHash("sha256").update(`openshelf csrf:${token}`).digest("hex");
	const now = Date.now();
	const origin = options.origin ?? "https://test.example";
	await db.batch([
		db
			.prepare(
				"INSERT OR IGNORE INTO users (id, google_sub, email, admin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.bind(id, `test-${id}`, email, Number(options.admin ?? false), now, now),
		db
			.prepare(
				`INSERT INTO auth_sessions (token_hash, user_id, origin, created_at, last_seen_at, expires_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
			)
			.bind(tokenHash, id, origin, now, now, now + 3_600_000),
	]);
	const cookie = `__Host-openshelf=${token}`;
	return {
		id,
		email,
		csrf,
		cookie,
		tokenHash,
		headers: { Cookie: cookie, Origin: origin, "X-CSRF-Token": csrf },
	};
}
