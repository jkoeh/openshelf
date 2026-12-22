import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import app from "../../src/index";
import { seedSession } from "../session";

const origin = "https://test.example";
const endpoint = `${origin}/api/v1/reading-progress`;
const book = "book/lewis-carroll/alices-adventures-in-wonderland";
const audio = {
	revision: 0,
	section: 2,
	audioTime: 9.25,
	scroll: 0.3,
	rendition: "kokoro-af-heart",
	build: "0123456789abcdef",
};
const source = { ...audio, audioTime: 0, rendition: null, build: null };

function request(key: string | null, options: RequestInit = {}) {
	const url = new URL(endpoint);
	if (key !== null) url.searchParams.set("key", key);
	return app.request(url, options, env);
}

function save(key: string, headers: HeadersInit, position: object = audio) {
	const json = new Headers(headers);
	json.set("Content-Type", "application/json");
	return request(key, { method: "PUT", headers: json, body: JSON.stringify(position) });
}

function privateResponse(response: Response) {
	expect(response.headers.get("Cache-Control")).toBe("private, no-store");
	expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
}

describe("reading progress", () => {
	it("round-trips a published position and isolates users, sessions, and title keys", async () => {
		const alice = await seedSession(env.JOB_DB);
		const bob = await seedSession(env.JOB_DB, { admin: true });
		const empty = await request(book, { headers: { Cookie: alice.cookie } });
		privateResponse(empty);
		expect(empty.status).toBe(200);
		expect(await empty.json()).toEqual({ progress: null });

		const created = await save(book, alice.headers);
		privateResponse(created);
		expect(created.status).toBe(200);
		const saved = await created.json<{ progress: typeof audio & { updatedAt: string } }>();
		expect(saved.progress).toMatchObject({ ...audio, revision: 1 });
		expect(new Date(saved.progress.updatedAt).toISOString()).toBe(saved.progress.updatedAt);

		const otherSession = await seedSession(env.JOB_DB, { id: alice.id });
		const get = await request(book, { headers: otherSession.headers });
		expect(await get.json()).toEqual(saved);
		const otherTitle = await request("book/lewis-carroll/through-the-looking-glass", {
			headers: alice.headers,
		});
		expect(await otherTitle.json()).toEqual({ progress: null });
		const otherUser = await request(book, { headers: bob.headers });
		expect(await otherUser.json()).toEqual({ progress: null });
		expect((await save(book, bob.headers, { ...audio, revision: 1 })).status).toBe(409);
		expect((await save(book, bob.headers, { ...audio, section: 23 })).status).toBe(200);
		expect(await (await request(book, { headers: alice.headers })).json()).toEqual(saved);
	});

	it("applies only one concurrent write for a given revision", async () => {
		const user = await seedSession(env.JOB_DB);
		for (const revision of [0, 1]) {
			const results = await Promise.all([
				save(book, user.headers, { ...audio, revision, section: 4 }),
				save(book, user.headers, { ...audio, revision, section: 5 }),
			]);
			expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
			const committed = results[0].status === 200 ? results[0] : results[1];
			const conflict = results[0].status === 409 ? results[0] : results[1];
			privateResponse(conflict);
			expect(await conflict.json()).toMatchObject({ error: { code: "STALE_REVISION" } });
			const saved = await committed.json();
			expect(saved).toMatchObject({ progress: { revision: revision + 1 } });
			expect(await (await request(book, { headers: user.headers })).json()).toEqual(saved);
		}
		expect((await save(book, user.headers)).status).toBe(409);
	});

	it("accepts public sources and account keys without granting asset access", async () => {
		const user = await seedSession(env.JOB_DB);
		const id = crypto.randomUUID();
		for (const key of [
			"source/gutenberg:11",
			"source/standardebooks:lewis-carroll/alices-adventures-in-wonderland",
			"source/wikisource:zh:1:2:0123456789abcdef",
			`upload/${id}`,
		]) {
			const result = await save(key, user.headers, source);
			expect(result.status).toBe(200);
			expect(await (await request(key, { headers: user.headers })).json()).toMatchObject({
				progress: { ...source, revision: 1 },
			});
		}
		expect((await save(`book/user-book/${id}`, user.headers)).status).toBe(200);
		const asset = await app.request(
			`${origin}/api/v1/books/user-book/${id}/epub`,
			{
				headers: user.headers,
			},
			env,
		);
		expect(asset.status).toBe(404);
	});

	it("requires a live same-origin session and validates CSRF", async () => {
		const user = await seedSession(env.JOB_DB);
		const other = await seedSession(env.JOB_DB);

		const unsafeReads: HeadersInit[] = [
			{},
			{ Authorization: `Bearer ${env.OWNER_TOKEN}` },
			{ Cookie: user.cookie, Origin: "https://other.example" },
			{ Cookie: user.cookie, "Sec-Fetch-Site": "cross-site" },
			{ Cookie: user.cookie, "X-CSRF-Token": other.csrf },
		];
		for (const headers of unsafeReads) {
			const denied = await request(book, { headers });
			expect(denied.status).toBe(401);
			privateResponse(denied);
		}
		const unsafeWrites: HeadersInit[] = [
			{ Cookie: user.cookie, Origin: origin },
			{ Cookie: user.cookie, "X-CSRF-Token": user.csrf },
			{ ...user.headers, Origin: "https://other.example" },
			{ ...user.headers, "Sec-Fetch-Site": "cross-site" },
			{ ...user.headers, "X-CSRF-Token": other.csrf },
		];
		for (const headers of unsafeWrites) {
			const denied = await save(book, headers);
			expect(denied.status).toBe(401);
			privateResponse(denied);
		}
		await env.JOB_DB.prepare("UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ?")
			.bind(Date.now(), user.tokenHash)
			.run();
		expect((await request(book, { headers: user.headers })).status).toBe(401);
		expect((await save(book, user.headers)).status).toBe(401);
		expect(await (await request(book, { headers: other.headers })).json()).toEqual({
			progress: null,
		});
	});

	it("rejects invalid keys, coordinates, request bodies, and user overrides", async () => {
		const user = await seedSession(env.JOB_DB);
		for (const key of [
			null,
			"book/a/../b",
			"book/user-book/not-a-uuid",
			"book/a/b\n",
			"book/a/b%2Fc",
			"source/ownerupload:55c18e0c-9ab6-4a9f-8f5d-8bbaab153308",
			"source/standardebooks:bad/path/..",
			"upload/nope",
			`book/a/${"a".repeat(513)}`,
		]) {
			const result = await request(key, { headers: user.headers });
			expect(result.status).toBe(400);
			privateResponse(result);
		}
		const override = await app.request(
			`${endpoint}?key=${encodeURIComponent(book)}&userId=${crypto.randomUUID()}`,
			{ headers: user.headers },
			env,
		);
		expect(override.status).toBe(400);
		for (const fields of [
			{ section: 0 },
			{ section: 1.5 },
			{ audioTime: -1 },
			{ scroll: 1.01 },
			{ revision: -1 },
			{ revision: Number.MAX_SAFE_INTEGER + 1 },
			{ rendition: null },
			{ build: null },
			{ build: "../abcdef" },
			{ updatedAt: "2026-06-01T00:00:00.000Z" },
			{ userId: user.id },
		]) {
			expect((await save(book, user.headers, { ...audio, ...fields })).status).toBe(400);
		}
		expect((await save(book, user.headers, source)).status).toBe(400);
		expect((await save("source/gutenberg:11", user.headers, audio)).status).toBe(400);
		expect(
			(await save("source/gutenberg:11", user.headers, { ...source, audioTime: 1 })).status,
		).toBe(400);
		const headers = { ...user.headers, "Content-Type": "application/json" };
		const malformed = await request(book, { method: "PUT", headers, body: "{" });
		expect(malformed.status).toBe(400);
		privateResponse(malformed);
		const oversized = await request(book, { method: "PUT", headers, body: " ".repeat(2049) });
		expect(oversized.status).toBe(413);
		privateResponse(oversized);
		expect(await (await request(book, { headers })).json()).toEqual({ progress: null });
	});

	it("documents both methods in the generated OpenAPI resource", async () => {
		const response = await app.request(`${origin}/api/v1/openapi.json`, {}, env);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			paths: {
				"/api/v1/reading-progress": {
					get: { responses: { 200: {} } },
					put: { responses: { 200: {}, 409: {} } },
				},
			},
		});
	});
});
