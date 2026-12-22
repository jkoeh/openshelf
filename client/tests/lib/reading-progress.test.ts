import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, fetchReadingProgress, putReadingProgress } from "../../lib/api";
import { attachReadingProgress, type ReadingProgressRecord } from "../../lib/reading-progress";
import { getAccountReadingProgress, saveAccountReadingProgress } from "../../lib/storage";

const storage = vi.hoisted(() => new Map<string, string>());

vi.mock("react-native-mmkv", () => ({
	createMMKV: () => ({
		set: (key: string, value: string) => storage.set(key, value),
		getString: (key: string) => storage.get(key),
	}),
}));

vi.mock("../../lib/api", async (importOriginal) => ({
	...await importOriginal<typeof import("../../lib/api")>(),
	fetchReadingProgress: vi.fn(),
	putReadingProgress: vi.fn(),
}));

const key = "book/example/book";
const session = { csrf: "account-csrf" };
const position = { section: 2, audioTime: 12.5, scroll: 0.2, rendition: "kokoro", build: "abcdef" };
const updatedAt = "2026-12-12T12:00:00Z";
const fetchProgress = vi.mocked(fetchReadingProgress);
const putProgress = vi.mocked(putReadingProgress);
const releases: ReturnType<typeof attachReadingProgress>["release"][] = [];

function connect(bookKey = key, accountId = "account") {
	const { sync, release } = attachReadingProgress(bookKey, accountId);
	releases.push(release);
	return sync;
}

describe("account reading progress journal", () => {
	beforeEach(() => {
		storage.clear();
		fetchProgress.mockReset();
		putProgress.mockReset();
	});
	afterEach(async () => {
		for (const release of releases.splice(0)) release();
		await Promise.resolve();
		await Promise.resolve();
		vi.useRealTimers();
	});

	it("journals offline edits by account and title and sends the most recent one on retry", async () => {
		const sync = connect();
		const newer = { ...position, section: 3, audioTime: 0 };
		putProgress.mockRejectedValueOnce(new Error("Offline"));
		sync.save(position);
		await sync.flush(session);
		sync.save(newer);
		expect(connect(key, "other").progress).toBeNull();
		expect(connect("source/example").progress).toBeNull();
		expect(getAccountReadingProgress(key, "account")).toMatchObject({ progress: newer, dirty: true });
		fetchProgress.mockRejectedValueOnce(new Error("Offline"));
		expect(await sync.load(session)).toMatchObject(newer);
		const confirmed = { ...newer, updatedAt, revision: 1 };
		putProgress.mockResolvedValueOnce({ progress: confirmed });
		await sync.flush(session);
		expect(putProgress).toHaveBeenLastCalledWith(key, session, { ...newer, revision: 0 }, expect.anything());
		expect(getAccountReadingProgress(key, "account")).toEqual({ progress: confirmed, dirty: false });
	});

	it("falls back to the cache on a bounded read and ignores the late response", async () => {
		vi.useFakeTimers();
		const sync = connect();
		sync.save(position);
		let complete!: (result: { progress: ReadingProgressRecord }) => void;
		fetchProgress.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
		const load = sync.load(session);
		await vi.advanceTimersByTimeAsync(1_500);
		expect(await load).toMatchObject(position);
		expect(fetchProgress.mock.calls[0]?.[2]?.aborted).toBe(true);
		complete({ progress: { ...position, section: 5, revision: 2, updatedAt } });
		await Promise.resolve();
		expect(sync.progress).toMatchObject(position);
	});

	it("serializes writes across views and advances the base of a position saved during a write", async () => {
		const sync = connect();
		const otherView = connect();
		const newer = { ...position, audioTime: 20 };
		let complete!: (result: { progress: ReadingProgressRecord }) => void;
		const first = { ...position, updatedAt, revision: 1 };
		const second = { ...newer, updatedAt, revision: 2 };
		putProgress.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
		putProgress.mockResolvedValueOnce({ progress: second });
		sync.save(position);
		const firstWrite = sync.flush(session);
		otherView.save(newer);
		const secondWrite = otherView.flush(session, true);
		expect(putProgress).toHaveBeenCalledTimes(1);
		complete({ progress: first });
		await Promise.all([firstWrite, secondWrite]);
		expect(putProgress).toHaveBeenLastCalledWith(
			key, session, { ...newer, revision: 1 }, expect.objectContaining({ keepalive: true }),
		);
		expect(sync.progress).toEqual(second);
	});

	it("re-reads a conflict and does not write the stale position against a newer remote revision", async () => {
		const sync = connect();
		const reader = sync.openReader();
		sync.finishOpening(reader);
		const remote = { ...position, section: 1, revision: 4, updatedAt };
		fetchProgress.mockResolvedValueOnce({ progress: remote });
		putProgress.mockRejectedValueOnce(new ApiError(409, "PROGRESS_CONFLICT", "Conflict"));
		sync.save(position, reader);
		await sync.flush(session, false, reader);
		expect(sync.save({ ...position, audioTime: 25 }, reader)).toBe(false);
		await sync.flush(session, false, reader);
		expect(fetchProgress).toHaveBeenCalledTimes(1);
		expect(putProgress).toHaveBeenCalledTimes(1);
		expect(sync.progress).toEqual(remote);
		expect(getAccountReadingProgress(key, "account")?.dirty).toBe(false);
		const reopened = sync.openReader();
		expect(sync.save(position, reader)).toBe(false);
		expect(sync.save(position, reopened)).toBe(true);
		expect(sync.progress?.revision).toBe(4);
	});

	it("keeps a newer position acknowledged in another tab and blocks edits from the stale tab", async () => {
		const sync = connect();
		const original = { ...position, revision: 1, updatedAt };
		const remote = { ...position, section: 3, revision: 2, updatedAt };
		const reader = sync.openReader();
		fetchProgress.mockResolvedValueOnce({ progress: original });
		await sync.load(session);
		sync.finishOpening(reader);
		sync.save({ ...position, audioTime: 14 }, reader);
		saveAccountReadingProgress(key, "account", { progress: remote, dirty: false });
		expect(sync.save({ ...position, audioTime: 15 }, reader)).toBe(false);
		await sync.flush(session, true, reader);
		expect(getAccountReadingProgress(key, "account")).toEqual({ progress: remote, dirty: false });
		expect(putProgress).not.toHaveBeenCalled();
	});
});
