import { ApiError } from "./api";

export const READER_LOAD_TIMEOUT_MS = 10_000;
export const READER_RETRY_DELAYS_MS = [350, 1_000] as const;

export async function loadReaderData<T>(
	load: (signal: AbortSignal, retry: boolean) => Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		if (signal.aborted) throw new Error("Reader load canceled");
		const controller = new AbortController();
		let timeout: ReturnType<typeof setTimeout> | undefined;
		let cancel: () => void = () => {};
		const interruption = new Promise<never>((_, reject) => {
			cancel = () => {
				reject(new Error("Reader load canceled"));
				controller.abort();
			};
			signal.addEventListener("abort", cancel, { once: true });
			timeout = setTimeout(() => {
				reject(new TypeError("Reader load timed out"));
				controller.abort();
			}, READER_LOAD_TIMEOUT_MS);
		});
		try {
			return await Promise.race([load(controller.signal, attempt > 0), interruption]);
		} catch (error) {
			const retryable = error instanceof TypeError || (error instanceof ApiError && (
				error.status === 408 || error.status === 429 || error.status >= 500
			));
			if (signal.aborted || !retryable || attempt >= READER_RETRY_DELAYS_MS.length) throw error;
		} finally {
			clearTimeout(timeout);
			signal.removeEventListener("abort", cancel);
		}
		await new Promise<void>((resolve) => {
			const done = () => {
				clearTimeout(delay);
				signal.removeEventListener("abort", done);
				resolve();
			};
			const delay = setTimeout(done, READER_RETRY_DELAYS_MS[attempt]);
			signal.addEventListener("abort", done, { once: true });
			if (signal.aborted) done();
		});
	}
}
