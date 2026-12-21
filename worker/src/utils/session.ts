import { parse } from "hono/utils/cookie";
import type { Env } from "../types";
import { equalSecrets } from "./job-auth";

export const SESSION_COOKIE = "__Host-openshelf";
export const LOGIN_COOKIE = "__Host-openshelf-login";
export const SESSION_AGE_SECONDS = 30 * 24 * 60 * 60;
export const SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
const TOUCH_AFTER_MS = 60 * 60 * 1000;
const tokenPattern = /^[0-9a-f]{64}$/;

export type SessionUser = { id: string; email: string; admin: boolean };

function hex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function newBrowserToken(): string {
	return hex(crypto.getRandomValues(new Uint8Array(32)));
}

export async function tokenDigest(value: string): Promise<string> {
	return hex(
		new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
	);
}

export function browserToken(request: Request, name: string): string | null {
	const token = parse(request.headers.get("Cookie") ?? "", name)[name];
	return token && tokenPattern.test(token) ? token : null;
}

function safeMethod(method: string): boolean {
	return method === "GET" || method === "HEAD" || method === "OPTIONS";
}

export function trustedBrowserRequest(request: Request): boolean {
	const origin = request.headers.get("Origin");
	if (origin !== null || !safeMethod(request.method)) {
		if (origin !== new URL(request.url).origin) return false;
	}
	const site = request.headers.get("Sec-Fetch-Site");
	return site === null || site === "same-origin" || site === "none";
}

export function csrfToken(token: string): Promise<string> {
	return tokenDigest(`openshelf csrf:${token}`);
}

export async function validCsrf(request: Request, expected: string): Promise<boolean> {
	const supplied = request.headers.get("X-CSRF-Token") ?? "";
	return tokenPattern.test(supplied) && (await equalSecrets(supplied, expected));
}

export async function browserSession(request: Request, env: Env) {
	if (!env.JOB_DB || !trustedBrowserRequest(request)) return null;
	const token = browserToken(request, SESSION_COOKIE);
	if (!token) return null;
	const csrf = await csrfToken(token);
	if (!safeMethod(request.method) && !(await validCsrf(request, csrf))) return null;
	const tokenHash = await tokenDigest(token);
	const now = Date.now();
	const row = await env.JOB_DB.prepare(
		`SELECT users.id, users.email, users.admin, auth_sessions.last_seen_at, auth_sessions.expires_at
		 FROM auth_sessions JOIN users ON users.id = auth_sessions.user_id
		 WHERE token_hash = ? AND origin = ? AND expires_at > ? AND last_seen_at > ? AND revoked_at IS NULL`,
	)
		.bind(tokenHash, new URL(request.url).origin, now, now - SESSION_IDLE_MS)
		.first<{
			id: string;
			email: string;
			admin: number;
			last_seen_at: number;
			expires_at: number;
		}>();
	if (!row) return null;
	let lastSeen = row.last_seen_at;
	if (row.last_seen_at <= now - TOUCH_AFTER_MS) {
		await env.JOB_DB.prepare(
			`UPDATE auth_sessions SET last_seen_at = ?
			 WHERE token_hash = ? AND last_seen_at < ? AND revoked_at IS NULL`,
		)
			.bind(now, tokenHash, now)
			.run();
		lastSeen = now;
	}
	return {
		user: { id: row.id, email: row.email, admin: row.admin === 1 },
		csrf,
		tokenHash,
		expiresAt: Math.min(row.expires_at, lastSeen + SESSION_IDLE_MS),
	};
}

export async function sessionUser(request: Request, env: Env): Promise<SessionUser | null> {
	return (await browserSession(request, env))?.user ?? null;
}
