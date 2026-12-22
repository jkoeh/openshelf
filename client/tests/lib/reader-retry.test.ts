import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../lib/api";
import { loadReaderData, READER_LOAD_TIMEOUT_MS, READER_RETRY_DELAYS_MS } from "../../lib/reader-retry";

describe("reader data recovery", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("waits through a slow first failure and requests fresh data on retry", async () => {
		const load = vi.fn<(signal: AbortSignal, retry: boolean) => Promise<string>>()
			.mockImplementationOnce(() => new Promise((_, reject) => {
				setTimeout(() => reject(new ApiError(503, "TEMPORARY", "Temporary error")), 1_500);
			}))
			.mockResolvedValueOnce("chapter two");
		const result = loadReaderData(load, new AbortController().signal);
		await vi.advanceTimersByTimeAsync(1_499);
		expect(load).toHaveBeenCalledTimes(1);
		expect(load.mock.calls[0][1]).toBe(false);
		await vi.advanceTimersByTimeAsync(1 + READER_RETRY_DELAYS_MS[0]);
		await expect(result).resolves.toBe("chapter two");
		expect(load.mock.calls[1][1]).toBe(true);
	});

	it("aborts a timed-out attempt even if the fetch never settles", async () => {
		const load = vi.fn<(signal: AbortSignal, retry: boolean) => Promise<string>>()
			.mockImplementationOnce(() => new Promise(() => {}))
			.mockResolvedValueOnce("next chapter");
		const result = loadReaderData(load, new AbortController().signal);
		await vi.advanceTimersByTimeAsync(READER_LOAD_TIMEOUT_MS);
		expect(load.mock.calls[0][0].aborted).toBe(true);
		await vi.advanceTimersByTimeAsync(READER_RETRY_DELAYS_MS[0]);
		await expect(result).resolves.toBe("next chapter");
	});

	it("stops after three attempts and returns the last failure", async () => {
		const failure = new ApiError(503, "TEMPORARY", "Temporary error");
		const load = vi.fn().mockRejectedValue(failure);
		const result = expect(loadReaderData(load, new AbortController().signal)).rejects.toBe(failure);
		await vi.runAllTimersAsync();
		await result;
		expect(load).toHaveBeenCalledTimes(3);
	});

	it("does not retry an unauthorized uploaded chapter", async () => {
		const failure = new ApiError(404, "NOT_FOUND", "Book not found");
		const load = vi.fn().mockRejectedValue(failure);
		await expect(loadReaderData(load, new AbortController().signal)).rejects.toBe(failure);
		expect(load).toHaveBeenCalledTimes(1);
	});

	it("cancels retries when the reader leaves the chapter during backoff", async () => {
		const controller = new AbortController();
		const load = vi.fn().mockRejectedValue(new TypeError("Offline"));
		const result = expect(loadReaderData(load, controller.signal)).rejects.toThrow("canceled");
		await vi.advanceTimersByTimeAsync(10);
		controller.abort();
		await vi.runAllTimersAsync();
		await result;
		expect(load).toHaveBeenCalledTimes(1);
	});
});
