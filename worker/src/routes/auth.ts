import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { ErrorSchema } from "../schemas/error";
import type { Env } from "../types";
import { verifyGoogleIdentity } from "../utils/google-admin";
import { equalSecrets, noStore } from "../utils/job-auth";
import { createOpenAPIApp } from "../utils/openapi-app";
import {
	LOGIN_COOKIE,
	SESSION_AGE_SECONDS,
	SESSION_COOKIE,
	SESSION_IDLE_MS,
	browserSession,
	browserToken,
	csrfToken,
	newBrowserToken,
	tokenDigest,
	trustedBrowserRequest,
	validCsrf,
} from "../utils/session";

const LOGIN_AGE_SECONDS = 10 * 60;
const cookieOptions = { path: "/", secure: true, httpOnly: true, sameSite: "Lax" } as const;
const AuthSession = z
	.object({
		user: z.object({ id: z.string().uuid(), email: z.string(), admin: z.boolean() }).nullable(),
		csrf: z.string(),
		nonce: z.string(),
		expires_at: z.number().int().optional(),
	})
	.openapi("AuthSession");
const sessionResponse = {
	description: "Current session or anonymous sign-in challenge",
	content: { "application/json": { schema: AuthSession } },
};
const error = { description: "Error", content: { "application/json": { schema: ErrorSchema } } };
const csrfHeader = z.object({ "x-csrf-token": z.string() });

const session = createRoute({
	method: "get",
	path: "/session",
	tags: ["auth"],
	summary: "Read the browser session or begin Google sign-in",
	responses: { 200: sessionResponse, 403: error, 429: error, 503: error },
});

const google = createRoute({
	method: "post",
	path: "/google",
	tags: ["auth"],
	summary: "Exchange a Google credential for an OpenShelf session",
	request: {
		headers: csrfHeader,
		body: {
			required: true,
			content: {
				"application/json": { schema: z.object({ credential: z.string().min(100).max(4096) }) },
			},
		},
	},
	responses: {
		200: sessionResponse,
		400: error,
		401: error,
		403: error,
		413: error,
		429: error,
		503: error,
	},
});

const logout = createRoute({
	method: "post",
	path: "/logout",
	tags: ["auth"],
	summary: "Revoke the current browser session",
	request: { headers: csrfHeader },
	responses: { 200: sessionResponse, 400: error, 403: error, 503: error },
});

const unavailable = { error: { code: "UNAVAILABLE", message: "Google sign-in is unavailable" } };
const forbidden = {
	error: { code: "FORBIDDEN", message: "Invalid browser session or sign-in challenge" },
};
const limited = { error: { code: "RATE_LIMITED", message: "Too many sign-in attempts" } };

function allowAttempt(c: Context<{ Bindings: Env }>, purpose: string) {
	const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
	return c.env.AUTH_RATE_LIMITER?.limit({ key: `google-${purpose}:${ip}` });
}

async function challengeHash(
	db: D1Database,
	token: string,
	origin: string,
): Promise<string | null> {
	const hash = await tokenDigest(token);
	return db
		.prepare(
			"SELECT token_hash FROM google_login_challenges WHERE token_hash = ? AND origin = ? AND expires_at > ?",
		)
		.bind(hash, origin, Date.now())
		.first<string>("token_hash");
}

function loginNonce(token: string) {
	return tokenDigest(`openshelf nonce:${token}`);
}

async function anonymousSession(token: string) {
	const [csrf, nonce] = await Promise.all([csrfToken(token), loginNonce(token)]);
	return { user: null, csrf, nonce };
}

async function issueChallenge(c: Context<{ Bindings: Env }>, db: D1Database) {
	const token = newBrowserToken();
	const now = Date.now();
	const origin = new URL(c.req.url).origin;
	await db.batch([
		db
			.prepare(
				`DELETE FROM google_login_challenges WHERE token_hash IN
			 (SELECT token_hash FROM google_login_challenges WHERE expires_at <= ? LIMIT 32)`,
			)
			.bind(now),
		db
			.prepare(
				"INSERT INTO google_login_challenges (token_hash, origin, expires_at) VALUES (?, ?, ?)",
			)
			.bind(await tokenDigest(token), origin, now + LOGIN_AGE_SECONDS * 1000),
	]);
	setCookie(c, LOGIN_COOKIE, token, { ...cookieOptions, maxAge: LOGIN_AGE_SECONDS });
	return anonymousSession(token);
}

const app = createOpenAPIApp<{ Bindings: Env }>();

app.use("*", async (c, next) => {
	c.header("Cache-Control", noStore["Cache-Control"]);
	if (!trustedBrowserRequest(c.req.raw)) return c.json(forbidden, 403);
	await next();
});

app.use(
	"/google",
	bodyLimit({
		maxSize: 8192,
		onError: (c) =>
			c.json({ error: { code: "TOO_LARGE", message: "Credential is too large" } }, 413),
	}),
);

app.onError((err, c) => {
	if (err instanceof HTTPException && err.status === 400) {
		return c.json({ error: { code: "INVALID_PARAM", message: "Invalid credential request" } }, 400);
	}
	throw err;
});

app.openapi(session, async (c) => {
	const db = c.env.JOB_DB;
	if (!db) return c.json(unavailable, 503);
	const current = await browserSession(c.req.raw, c.env);
	if (current) {
		return c.json(
			{ user: current.user, csrf: current.csrf, nonce: "", expires_at: current.expiresAt },
			200,
		);
	}
	if (!c.env.GOOGLE_CLIENT_ID || !c.env.AUTH_RATE_LIMITER) return c.json(unavailable, 503);
	const token = browserToken(c.req.raw, LOGIN_COOKIE);
	if (token && (await challengeHash(db, token, new URL(c.req.url).origin))) {
		return c.json(await anonymousSession(token), 200);
	}
	if (!(await allowAttempt(c, "challenge"))?.success) return c.json(limited, 429);
	return c.json(await issueChallenge(c, db), 200);
});

app.openapi(google, async (c) => {
	const db = c.env.JOB_DB;
	const clientId = c.env.GOOGLE_CLIENT_ID;
	if (!db || !clientId || !c.env.AUTH_RATE_LIMITER) return c.json(unavailable, 503);
	if (!(await allowAttempt(c, "exchange"))?.success) return c.json(limited, 429);
	const origin = new URL(c.req.url).origin;
	const token = browserToken(c.req.raw, LOGIN_COOKIE);
	if (!token || !(await validCsrf(c.req.raw, await csrfToken(token))))
		return c.json(forbidden, 403);
	const hash = await challengeHash(db, token, origin);
	if (!hash) return c.json(forbidden, 403);
	const identity = await verifyGoogleIdentity(c.req.valid("json").credential, clientId);
	if (!identity?.nonce || !(await equalSecrets(identity.nonce, await loginNonce(token)))) {
		return c.json({ error: { code: "UNAUTHORIZED", message: "Invalid Google credential" } }, 401);
	}
	const now = Date.now();
	const consumed = await db
		.prepare(
			"DELETE FROM google_login_challenges WHERE token_hash = ? AND origin = ? AND expires_at > ? RETURNING token_hash",
		)
		.bind(hash, origin, now)
		.first<string>("token_hash");
	if (!consumed) return c.json(forbidden, 403);
	const sessionToken = newBrowserToken();
	const previous = browserToken(c.req.raw, SESSION_COOKIE);
	const [newHash, csrf, previousHash] = await Promise.all([
		tokenDigest(sessionToken),
		csrfToken(sessionToken),
		previous ? tokenDigest(previous) : null,
	]);
	const admin = Number(identity.admin);
	const [, users] = await db.batch<{ id: string }>([
		db
			.prepare(
				`UPDATE auth_sessions SET revoked_at = ? WHERE revoked_at IS NULL AND
			 ((token_hash = ? AND origin = ?) OR user_id =
			 (SELECT id FROM users WHERE google_sub = ? AND admin <> ?))`,
			)
			.bind(now, previousHash, origin, identity.sub, admin),
		db
			.prepare(
				`INSERT INTO users (id, google_sub, email, admin, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (google_sub) DO UPDATE SET
			 email = excluded.email, admin = excluded.admin, updated_at = excluded.updated_at RETURNING id`,
			)
			.bind(crypto.randomUUID(), identity.sub, identity.email, admin, now, now),
		db
			.prepare(
				`INSERT INTO auth_sessions (token_hash, user_id, origin, created_at, last_seen_at, expires_at)
			 SELECT ?, id, ?, ?, ?, ? FROM users WHERE google_sub = ?`,
			)
			.bind(newHash, origin, now, now, now + SESSION_AGE_SECONDS * 1000, identity.sub),
		db
			.prepare(
				`DELETE FROM auth_sessions WHERE token_hash IN
			 (SELECT token_hash FROM auth_sessions WHERE expires_at <= ? LIMIT 32)`,
			)
			.bind(now),
	]);
	setCookie(c, LOGIN_COOKIE, "", { ...cookieOptions, maxAge: 0 });
	setCookie(c, SESSION_COOKIE, sessionToken, { ...cookieOptions, maxAge: SESSION_AGE_SECONDS });
	return c.json(
		{
			user: { id: users.results[0].id, email: identity.email, admin: identity.admin },
			csrf,
			nonce: "",
			expires_at: now + SESSION_IDLE_MS,
		},
		200,
	);
});

app.openapi(logout, async (c) => {
	const db = c.env.JOB_DB;
	if (!db) return c.json(unavailable, 503);
	const current = await browserSession(c.req.raw, c.env);
	if (!current) return c.json(forbidden, 403);
	await db
		.prepare("UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
		.bind(Date.now(), current.tokenHash)
		.run();
	setCookie(c, SESSION_COOKIE, "", { ...cookieOptions, maxAge: 0 });
	return c.json(await issueChallenge(c, db), 200);
});

export default app;
