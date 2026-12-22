import { ApiError, fetchReadingProgress, putReadingProgress, type SessionAccess } from "./api";
import { getAccountReadingProgress, saveAccountReadingProgress } from "./storage";

export interface ReadingPosition {
	section: number;
	audioTime: number;
	scroll: number;
	rendition: string | null;
	build: string | null;
}

export interface ReadingProgressRecord extends ReadingPosition {
	updatedAt: string;
	revision: number;
}

export interface ReadingProgressCache {
	progress: ReadingProgressRecord;
	dirty: boolean;
}

export const READING_PROGRESS_INTERVAL_MS = 10_000;
const READ_TIMEOUT_MS = 1_500;
const WRITE_TIMEOUT_MS = 8_000;

function samePosition(a: ReadingPosition, b: ReadingPosition): boolean {
	return a.section === b.section && a.audioTime === b.audioTime && a.scroll === b.scroll &&
		a.rendition === b.rendition && a.build === b.build;
}

async function withTimeout<T>(request: (signal: AbortSignal) => Promise<T>, delay: number): Promise<T> {
	const controller = new AbortController();
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			request(controller.signal),
			new Promise<never>((_, reject) => {
				timeout = setTimeout(() => {
					controller.abort();
					reject(new Error("Reading progress request timed out."));
				}, delay);
			}),
		]);
	} finally {
		clearTimeout(timeout);
	}
}

class ReadingProgressSync {
	private cache: ReadingProgressCache | null;
	private reading: Promise<void> | null = null;
	private writing: Promise<void> | null = null;
	private queued: { session: SessionAccess; keepalive: boolean; reader: number } | null = null;
	private reader = 0;
	private readerReady = false;
	private stale = false;

	constructor(private key: string, private accountId: string) {
		this.cache = getAccountReadingProgress(key, accountId);
	}

	private store(cache: ReadingProgressCache) {
		this.cache = cache;
		saveAccountReadingProgress(this.key, this.accountId, cache);
	}

	get progress(): ReadingProgressRecord | null {
		return this.cache?.progress ?? null;
	}

	openReader(): number {
		const stored = getAccountReadingProgress(this.key, this.accountId);
		if (stored && stored.progress.revision >= (this.progress?.revision ?? 0)) this.cache = stored;
		this.readerReady = false;
		this.stale = false;
		return ++this.reader;
	}

	finishOpening(reader: number) {
		if (reader === this.reader) this.readerReady = true;
	}

	private canSave(reader: number): boolean {
		if (reader !== this.reader || this.stale) return false;
		const stored = getAccountReadingProgress(this.key, this.accountId);
		if (stored && stored.progress.revision > (this.progress?.revision ?? 0)) {
			this.cache = stored;
			this.stale = true;
		}
		return !this.stale;
	}

	save(position: ReadingPosition, reader = this.reader): boolean {
		if (!this.canSave(reader)) return false;
		const previous = this.progress;
		if (previous && samePosition(previous, position)) return false;
		this.store({
			progress: { ...position, updatedAt: new Date().toISOString(), revision: previous?.revision ?? 0 },
			dirty: true,
		});
		return true;
	}

	async load(session: SessionAccess): Promise<ReadingProgressRecord | null> {
		if (!this.reading && !this.writing) {
			this.reading = this.reconcile(session).finally(() => { this.reading = null; });
		}
		await this.reading;
		return this.progress;
	}

	private async reconcile(session: SessionAccess): Promise<void> {
		try {
			const { progress } = await withTimeout(
				(signal) => fetchReadingProgress(this.key, session, signal), READ_TIMEOUT_MS,
			);
			if (!progress) return;
			const local = this.cache;
			if (!local || progress.revision > local.progress.revision) {
				if (this.readerReady) this.stale = true;
				this.store({ progress, dirty: false });
			}
		} catch {
			// The reader can continue from the local journal while the service is unavailable.
		}
	}

	flush(session: SessionAccess, keepalive = false, reader = this.reader): Promise<void> {
		if (!this.cache?.dirty || !this.canSave(reader)) return Promise.resolve();
		if (this.writing) {
			this.queued = { session, keepalive: keepalive || this.queued?.keepalive === true, reader };
			return this.writing;
		}
		this.writing = this.send(session, keepalive, reader).finally(() => {
			this.writing = null;
			const queued = this.queued;
			this.queued = null;
			if (queued) return this.flush(queued.session, queued.keepalive, queued.reader);
		});
		return this.writing;
	}

	private async send(session: SessionAccess, keepalive: boolean, reader: number): Promise<void> {
		if (this.reading) await this.reading;
		if (!this.canSave(reader)) return;
		const pending = this.cache;
		if (!pending?.dirty) return;
		const { updatedAt: _updatedAt, ...position } = pending.progress;
		try {
			const { progress } = await withTimeout(
				(signal) => putReadingProgress(this.key, session, position, { signal, keepalive }),
				WRITE_TIMEOUT_MS,
			);
			const local = this.cache;
			if (local?.progress.revision !== position.revision) return;
			this.store({ progress, dirty: false });
			if (local.dirty && !samePosition(local.progress, pending.progress)) {
				this.store({ progress: { ...local.progress, revision: progress.revision }, dirty: true });
			}
		} catch (error) {
			if (error instanceof ApiError && error.status === 409) {
				this.stale = true;
				await this.reconcile(session);
			}
		}
	}

	async settled(): Promise<void> {
		await Promise.all([this.reading, this.writing]);
	}
}

const active = new Map<string, { sync: ReadingProgressSync; users: number }>();

export function attachReadingProgress(key: string, accountId: string) {
	const id = JSON.stringify([accountId, key]);
	const entry = active.get(id) ?? { sync: new ReadingProgressSync(key, accountId), users: 0 };
	entry.users++;
	active.set(id, entry);
	return {
		sync: entry.sync,
		release() {
			entry.users--;
			void entry.sync.settled().then(() => {
				if (entry.users === 0 && active.get(id) === entry) active.delete(id);
			});
		},
	};
}
