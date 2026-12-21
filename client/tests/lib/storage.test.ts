import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	getSavedBuildSelection,
	getSavedPlaybackRate,
	getSavedProgress,
	saveBuildSelection,
	savePlaybackRate,
	saveProgress,
} from "../../lib/storage";

const entries = vi.hoisted(() => new Map<string, string | number>());

vi.mock("react-native-mmkv", () => ({
	createMMKV: () => ({
		set: (key: string, value: string | number) => entries.set(key, value),
		getString: (key: string) => entries.get(key),
		getNumber: (key: string) => entries.get(key),
	}),
}));

describe("uploaded book playback preferences", () => {
	beforeEach(() => entries.clear());

	it("separates accounts and avoids retaining a guest's uploaded playback settings", () => {
		const author = "user-book";
		const title = "12345678-1234-4234-8234-000000000001";
		const rendition = "kokoro-af-heart";
		const build = "1234567890abcdef";
		const updatedAt = "2026-12-12T12:00:00Z";
		const position = { section: 2, audioTime: 12, updatedAt };
		const selection = { rendition, build, updatedAt };

		saveProgress(author, title, rendition, build, position, "first");
		saveBuildSelection(author, title, selection, "first");
		savePlaybackRate(1.25, "first");
		saveProgress(author, title, rendition, build, { ...position, section: 3 }, "second");
		savePlaybackRate(1.5, "second");
		saveProgress(author, title, rendition, build, position, null);
		saveBuildSelection(author, title, selection, null);
		savePlaybackRate(2, null);

		expect(getSavedProgress(author, title, rendition, build, "first")).toEqual(position);
		expect(getSavedBuildSelection(author, title, "first")).toEqual(selection);
		expect(getSavedPlaybackRate("first")).toBe(1.25);
		expect(getSavedProgress(author, title, rendition, build, "second")?.section).toBe(3);
		expect(getSavedBuildSelection(author, title, "second")).toBeNull();
		expect(getSavedPlaybackRate("second")).toBe(1.5);
		expect(getSavedProgress(author, title, rendition, build, null)).toBeNull();
		expect(getSavedBuildSelection(author, title, null)).toBeNull();
		expect(getSavedPlaybackRate(null)).toBe(1);
		expect(entries.size).toBe(5);
	});

	it("preserves the existing library's unscoped keys when no account is supplied", () => {
		const updatedAt = "2026-12-12T12:00:00Z";
		const progress = { section: 2, audioTime: 12, updatedAt };
		const selection = { rendition: "kokoro-af-heart", build: "1234567890abcdef", updatedAt };
		entries.set("progress:jane-austen/persuasion/kokoro-af-heart/1234567890abcdef", JSON.stringify(progress));
		entries.set("build-selection:jane-austen/persuasion", JSON.stringify(selection));
		entries.set("settings.playbackRate", 1.5);

		expect(getSavedProgress("jane-austen", "persuasion", selection.rendition, selection.build)).toEqual(progress);
		expect(getSavedBuildSelection("jane-austen", "persuasion")).toEqual(selection);
		expect(getSavedPlaybackRate()).toBe(1.5);
	});
});
