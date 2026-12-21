import { createMMKV } from "react-native-mmkv";

let _storage: ReturnType<typeof createMMKV> | null = null;

function getStorage() {
	if (!_storage) _storage = createMMKV();
	return _storage;
}

const KEYS = {
	theme: "settings.theme",
	fontSize: "settings.fontSize",
	playbackRate: "settings.playbackRate",
	syncEnabled: "settings.syncEnabled",
} as const;

export function getSavedTheme(): string | undefined {
	return getStorage().getString(KEYS.theme);
}

export function saveTheme(theme: string): void {
	getStorage().set(KEYS.theme, theme);
}

export function getSavedFontSize(): number {
	return getStorage().getNumber(KEYS.fontSize) || 18;
}

export function saveFontSize(size: number): void {
	getStorage().set(KEYS.fontSize, size);
}

export function getSavedPlaybackRate(accountId?: string | null): number {
	if (accountId === null) return 1.0;
	return getStorage().getNumber(accountStorageKey(KEYS.playbackRate, accountId)) || 1.0;
}

export function savePlaybackRate(rate: number, accountId?: string | null): void {
	if (accountId !== null) {
		getStorage().set(accountStorageKey(KEYS.playbackRate, accountId), rate);
	}
}

export function isSyncEnabled(): boolean {
	const val = getStorage().getString(KEYS.syncEnabled);
	return val === undefined ? true : val === "true";
}

export function saveSyncEnabled(enabled: boolean): void {
	getStorage().set(KEYS.syncEnabled, String(enabled));
}

export interface ReadingProgress {
	section: number;
	audioTime: number;
	updatedAt: string;
}

export interface SavedBuildSelection {
	rendition: string;
	build: string;
	updatedAt: string;
}

function accountStorageKey(key: string, accountId?: string): string {
	return accountId === undefined ? key : `account:${encodeURIComponent(accountId)}:${key}`;
}

function progressKey(
	author: string,
	title: string,
	rendition: string,
	build: string,
	accountId?: string,
): string {
	return accountStorageKey(`progress:${author}/${title}/${rendition}/${build}`, accountId);
}

function buildSelectionKey(author: string, title: string, accountId?: string): string {
	return accountStorageKey(`build-selection:${author}/${title}`, accountId);
}

export function getSavedProgress(
	author: string,
	title: string,
	rendition: string,
	build: string,
	accountId?: string | null,
): ReadingProgress | null {
	if (accountId === null) return null;
	const raw = getStorage().getString(progressKey(author, title, rendition, build, accountId));
	if (!raw) return null;
	try {
		return JSON.parse(raw) as ReadingProgress;
	} catch {
		return null;
	}
}

export function saveProgress(
	author: string,
	title: string,
	rendition: string,
	build: string,
	progress: ReadingProgress,
	accountId?: string | null,
): void {
	if (accountId !== null) {
		getStorage().set(
			progressKey(author, title, rendition, build, accountId),
			JSON.stringify(progress),
		);
	}
}

export function getSavedBuildSelection(
	author: string,
	title: string,
	accountId?: string | null,
): SavedBuildSelection | null {
	if (accountId === null) return null;
	const raw = getStorage().getString(buildSelectionKey(author, title, accountId));
	if (!raw) return null;
	try {
		return JSON.parse(raw) as SavedBuildSelection;
	} catch {
		return null;
	}
}

export function saveBuildSelection(
	author: string,
	title: string,
	selection: SavedBuildSelection,
	accountId?: string | null,
): void {
	if (accountId !== null) {
		getStorage().set(buildSelectionKey(author, title, accountId), JSON.stringify(selection));
	}
}
