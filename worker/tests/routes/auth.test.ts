import { env } from "cloudflare:test";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../../src/index";
import type { Env } from "../../src/types";
import { adminCredentialStatus } from "../../src/utils/google-admin";
import {
	LOGIN_COOKIE,
	SESSION_COOKIE,
	SESSION_IDLE_MS,
	sessionUser,
	tokenDigest,
} from "../../src/utils/session";
import { seedSession } from "../session";

const origin = "https://test.example";
const preview = "https://preview.example";
const clientId = "openshelf-test.apps.googleusercontent.com";
const bindings: Env = {
	R2_BUCKET: env.R2_BUCKET,
	JOB_DB: env.JOB_DB,
	GOOGLE_CLIENT_ID: clientId,
	AUTH_RATE_LIMITER: { limit: async () => ({ success: true }) },
};

let keyPair: Awaited<ReturnType<typeof generateKeyPair>>;
let jwk: Awaited<ReturnType<typeof exportJWK>>;

beforeAll(async () => {
	keyPair = await generateKeyPair("RS256");
	jwk = { ...(await exportJWK(keyPair.publicKey)), kid: "auth-test-key", alg: "RS256", use: "sig" };
});

beforeEach(() =>
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json({ keys: [jwk] })),
	),
);
afterEach(() => vi.unstubAllGlobals());

function sign(nonce: string, sub = "google-user-a", email = "reader@example.com", verified = true) {
	return new SignJWT({ email, email_verified: verified, nonce })
		.setProtectedHeader({ alg: "RS256", kid: "auth-test-key" })
		.setIssuer("https://accounts.google.com")
		.setAudience(clientId)
		.setSubject(sub)
		.setIssuedAt()
		.setExpirationTime("1h")
		.sign(keyPair.privateKey);
}

function call(path: string, init?: RequestInit, base = origin) {
	return app.request(`${base}/api/v1/auth${path}`, init, bindings);
}

function cookieFrom(response: Response, name: string) {
	const header = response.headers
		.getAll("Set-Cookie")
		.find((value) => value.startsWith(`${name}=`));
	if (!header) throw new Error(`Missing ${name} cookie on HTTP ${response.status}`);
	return { header, cookie: header.split(";")[0] };
}

async function challenge(base = origin) {
	const response = await call("/session", undefined, base);
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
	const state = await response.json<{ user: null; nonce: string; csrf: string }>();
	expect(state.user).toBeNull();
	expect(state.nonce).toHaveLength(64);
	const { header, cookie } = cookieFrom(response, LOGIN_COOKIE);
	for (const flag of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"])
		expect(header).toContain(flag);
	expect(header).not.toContain("Domain=");
	return { ...state, cookie };
}

function exchange(
	cookie: string,
	csrf: string,
	credential: string,
	base = origin,
	requestOrigin = base,
) {
	return call(
		"/google",
		{
			method: "POST",
			headers: {
				Origin: requestOrigin,
				Cookie: cookie,
				"X-CSRF-Token": csrf,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ credential }),
		},
		base,
	);
}

async function signIn(sub: string, email: string, verified = true) {
	const guest = await challenge();
	const response = await exchange(
		guest.cookie,
		guest.csrf,
		await sign(guest.nonce, sub, email, verified),
	);
	expect(response.status).toBe(200);
	const { cookie } = cookieFrom(response, SESSION_COOKIE);
	const state = await response.json<{
		user: { id: string; email: string; admin: boolean };
		csrf: string;
		nonce: string;
		expires_at: number;
	}>();
	return { ...state, cookie };
}

describe("same-origin browser sessions", () => {
	it("binds nonce and CSRF to a browser challenge and consumes it only once", async () => {
		const first = await challenge();
		const second = await challenge();
		const existing = await call("/session", { headers: { Cookie: first.cookie } });
		expect(await existing.json()).toEqual({ user: null, nonce: first.nonce, csrf: first.csrf });
		const credential = await sign(first.nonce);
		expect((await exchange(second.cookie, first.csrf, credential)).status).toBe(403);
		expect((await exchange(second.cookie, second.csrf, credential)).status).toBe(401);
		expect((await exchange(first.cookie, first.csrf, credential, origin, preview)).status).toBe(
			403,
		);
		expect((await exchange(first.cookie, first.csrf, credential, preview)).status).toBe(403);
		const responses = await Promise.all([
			exchange(first.cookie, first.csrf, credential),
			exchange(first.cookie, first.csrf, credential),
		]);
		expect(responses.map((response) => response.status).sort()).toEqual([200, 403]);
		const accepted = responses.find((response) => response.ok);
		if (!accepted) throw new Error("No successful credential exchange");
		const state = await accepted.json<{
			user: { id: string; email: string; admin: boolean };
			csrf: string;
			nonce: string;
			expires_at: number;
		}>();
		expect(state).toMatchObject({
			user: { id: expect.any(String), email: "reader@example.com", admin: false },
			nonce: "",
		});
		expect(state.expires_at).toBeGreaterThan(Date.now());
		expect(state.csrf).not.toEqual(first.csrf);
		const { header, cookie } = cookieFrom(accepted, SESSION_COOKIE);
		for (const flag of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"])
			expect(header).toContain(flag);
		expect(header).not.toContain("Domain=");
		expect(cookieFrom(accepted, LOGIN_COOKIE).header).toContain("Max-Age=0");
		const read = await call("/session", { headers: { Cookie: cookie } });
		expect(await read.json()).toEqual(state);
		const rawToken = cookie.slice(SESSION_COOKIE.length + 1);
		const session = await env.JOB_DB.prepare(
			"SELECT token_hash, origin FROM auth_sessions WHERE user_id = ?",
		)
			.bind(state.user.id)
			.first();
		expect(session).toEqual({ token_hash: await tokenDigest(rawToken), origin });
		const differentHost = await call("/session", { headers: { Cookie: cookie } }, preview);
		expect(await differentHost.json()).toMatchObject({ user: null });
	});

	it("maps Google subjects to accounts and revokes sessions on a privilege change", async () => {
		const reader = await signIn("reader-sub", "reader@example.com");
		const other = await signIn("another-sub", "reader@example.com");
		expect(reader.user.id).not.toBe(other.user.id);
		const unverified = await signIn("reader-sub", "johnkoeh@gmail.com", false);
		expect(unverified.user).toEqual({
			id: reader.user.id,
			email: "johnkoeh@gmail.com",
			admin: false,
		});
		const owner = await signIn("reader-sub", "johnkoeh@gmail.com");
		expect(owner.user).toEqual({ id: reader.user.id, email: "johnkoeh@gmail.com", admin: true });
		const adminRequest = (cookie: string, csrf: string, requestOrigin = origin) =>
			new Request(`${origin}/api/v1/admin/example`, {
				method: "POST",
				headers: { Origin: requestOrigin, Cookie: cookie, "X-CSRF-Token": csrf },
			});
		expect(await adminCredentialStatus(adminRequest(owner.cookie, owner.csrf), bindings)).toBe(0);
		expect(await adminCredentialStatus(adminRequest(owner.cookie, other.csrf), bindings)).toBe(401);
		expect(
			await adminCredentialStatus(adminRequest(owner.cookie, owner.csrf, preview), bindings),
		).toBe(401);
		expect(await adminCredentialStatus(adminRequest(other.cookie, other.csrf), bindings)).toBe(401);
		expect(await sessionUser(adminRequest(reader.cookie, reader.csrf), bindings)).toBeNull();
		expect(
			await sessionUser(adminRequest(unverified.cookie, unverified.csrf), bindings),
		).toBeNull();
	});

	it("rejects foreign origins and revokes the session on sign-out", async () => {
		const user = await seedSession(env.JOB_DB);
		const invalidSite = await call("/session", {
			headers: { Cookie: user.cookie, "Sec-Fetch-Site": "same-site" },
		});
		expect(invalidSite.status).toBe(403);
		expect(invalidSite.headers.get("Set-Cookie")).toBeNull();
		const foreign = await call("/session", { headers: { Origin: preview, Cookie: user.cookie } });
		expect(foreign.status).toBe(403);
		expect(foreign.headers.get("Access-Control-Allow-Origin")).toBeNull();
		const preflight = await call("/google", { method: "OPTIONS", headers: { Origin: preview } });
		expect(preflight.headers.get("Access-Control-Allow-Origin")).toBeNull();
		expect(preflight.headers.get("Access-Control-Allow-Credentials")).toBeNull();
		const malformed = await call("/google", {
			method: "POST",
			headers: { ...user.headers, "Content-Type": "application/json" },
			body: "{",
		});
		expect(malformed.status).toBe(400);
		expect(malformed.headers.get("Cache-Control")).toBe("no-store");
		expect(await malformed.json()).toMatchObject({ error: { code: "INVALID_PARAM" } });
		const oversized = await call("/google", {
			method: "POST",
			headers: { ...user.headers, "Content-Type": "application/json" },
			body: JSON.stringify({ credential: "0".repeat(8192) }),
		});
		expect(oversized.status).toBe(413);
		expect(
			(
				await call("/logout", {
					method: "POST",
					headers: { ...user.headers, "X-CSRF-Token": "0".repeat(64) },
				})
			).status,
		).toBe(403);
		const logout = await call("/logout", { method: "POST", headers: user.headers });
		expect(logout.status).toBe(200);
		expect(cookieFrom(logout, SESSION_COOKIE).header).toContain("Max-Age=0");
		const { cookie } = cookieFrom(logout, LOGIN_COOKIE);
		const anonymous = await call("/session", { headers: { Cookie: cookie } });
		expect(await logout.json()).toEqual(await anonymous.json());
		expect(
			await sessionUser(
				new Request(`${origin}/api/v1/uploads`, { headers: { Cookie: user.cookie } }),
				bindings,
			),
		).toBeNull();
	});

	it("rejects idle or absolutely expired sessions and renews recorded activity", async () => {
		const stale = await seedSession(env.JOB_DB);
		const idle = await seedSession(env.JOB_DB);
		const expired = await seedSession(env.JOB_DB);
		const now = Date.now();
		await env.JOB_DB.batch([
			env.JOB_DB.prepare("UPDATE auth_sessions SET last_seen_at = ? WHERE token_hash = ?").bind(
				now - 7200_000,
				stale.tokenHash,
			),
			env.JOB_DB.prepare("UPDATE auth_sessions SET last_seen_at = ? WHERE token_hash = ?").bind(
				now - SESSION_IDLE_MS,
				idle.tokenHash,
			),
			env.JOB_DB.prepare("UPDATE auth_sessions SET expires_at = ? WHERE token_hash = ?").bind(
				now,
				expired.tokenHash,
			),
		]);
		const read = await call("/session", { headers: { Cookie: stale.cookie } });
		expect(await read.json()).toMatchObject({
			user: { id: stale.id },
			expires_at: expect.any(Number),
		});
		const latest = await env.JOB_DB.prepare(
			"SELECT last_seen_at FROM auth_sessions WHERE token_hash = ?",
		)
			.bind(stale.tokenHash)
			.first<number>("last_seen_at");
		expect(latest).toBeGreaterThanOrEqual(now);
		for (const { cookie } of [idle, expired]) {
			const response = await call("/session", { headers: { Cookie: cookie } });
			expect(await response.json()).toMatchObject({ user: null });
		}
	});
});
