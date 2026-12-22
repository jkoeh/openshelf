import type { Manifest, ManifestSection, SectionResponse } from "../../types";

const apiPrefix = "/__storybook/api";
const bookPath = `${apiPrefix}/books/sample-author/sample-book`;
const rendition = "sample-narration";
const build = "0000000000000001";
export const chapters = [
	"The lighthouse stood at the end of the pier.",
	"The ferry approached the harbor.",
];

const sections = chapters.map(
	(_, index): ManifestSection => ({
		sequence: index + 1,
		section_type: "chapter",
		ordinal: index + 1,
		display_label: `Chapter ${index + 1}`,
		display_title: "",
		filename: `section-${index + 1}.m4a`,
		duration_seconds: 60,
		word_count: chapters[index].split(" ").length,
	}),
);

const manifest: Manifest = {
	title: "The Harbor",
	author: "Sample Author",
	source: "Storybook fixture",
	renditions: {
		[rendition]: {
			voice: "Sample voice",
			engine: "sample",
			display: "Sample narration",
			current_build: build,
			available_builds: [build],
			total_duration_seconds: 120,
			sections,
		},
	},
};

function sectionResponse(chapter: number): SectionResponse {
	const section = sections[chapter - 1];
	return {
		sequence: section.sequence,
		section_type: section.section_type,
		ordinal: section.ordinal,
		heading: {
			display_label: section.display_label,
			display_title: section.display_title,
			spoken_text: section.display_label,
		},
		chunks: [chapters[chapter - 1]],
		word_count: section.word_count,
	};
}

// Drive the real web audio adapter with media events and no media requests.
class FixtureAudio extends EventTarget {
	#src = "";
	readonly HAVE_CURRENT_DATA = 2;
	error: { code: number; message: string } | null = null;
	currentTime = 0;
	duration = 0;
	readyState = 0;
	paused = true;
	ended = false;

	constructor(
		private readonly onSource: (source: string, audio: FixtureAudio) => void,
		private readonly beforePlay: (source: string) => void,
		src?: string,
	) {
		super();
		if (src) this.src = src;
	}

	get src() {
		return this.#src;
	}

	set src(src: string) {
		this.#src = src;
		this.currentTime = 0;
		this.duration = 0;
		this.readyState = 0;
		this.paused = true;
		this.ended = false;
		this.error = null;
		queueMicrotask(() => {
			if (this.#src === src) this.onSource(src, this);
		});
	}

	ready() {
		this.readyState = 4;
		this.duration = 60;
		this.dispatchEvent(new Event("loadedmetadata"));
		this.dispatchEvent(new Event("canplay"));
	}

	async play() {
		if (this.readyState < 3) throw new DOMException("Audio is still loading", "NotSupportedError");
		this.beforePlay(this.src);
		this.paused = false;
		this.ended = false;
		this.dispatchEvent(new Event("play"));
		this.dispatchEvent(new Event("playing"));
	}

	pause() {
		if (this.paused) return;
		this.paused = true;
		this.dispatchEvent(new Event("pause"));
	}

	finish() {
		this.currentTime = this.duration;
		this.paused = true;
		this.ended = true;
		this.dispatchEvent(new Event("ended"));
	}

	fail() {
		this.error = { code: 2, message: "Fixture audio request failed" };
		this.dispatchEvent(new Event("error"));
	}

	removeAttribute(name: string) {
		if (name === "src") this.src = "";
	}

	hasAttribute(name: string) {
		return name === "src" && Boolean(this.src);
	}

	load() {}
}

export type ReaderScenario =
	| "cold-audio"
	| "chapter-failure"
	| "audio-failure"
	| "blocked-autoplay";

export function installReaderFixture(scenario: ReaderScenario) {
	const originalAudio = window.Audio;
	const originalFetch = window.fetch;
	const audio: FixtureAudio[] = [];
	const sectionRequests: number[] = [];
	const secondAudioRequests: string[] = [];
	let secondChapterFails = scenario === "chapter-failure";
	let secondAudioFails = scenario === "audio-failure";
	let blockAutoplay = scenario === "blocked-autoplay";
	const isChapterAudio = (source: string, chapter: number) =>
		source.includes(`${bookPath}/sections/${chapter}/audio?`);
	const onSource = (source: string, element: FixtureAudio) => {
		if (isChapterAudio(source, 1)) element.ready();
		if (isChapterAudio(source, 2)) {
			secondAudioRequests.push(source);
			if (secondAudioFails) element.fail();
		}
	};
	const beforePlay = (source: string) => {
		if (!blockAutoplay || !isChapterAudio(source, 2)) return;
		blockAutoplay = false;
		throw new DOMException("Playback requires a user gesture", "NotAllowedError");
	};

	window.Audio = class extends FixtureAudio {
		constructor(src?: string) {
			super(onSource, beforePlay, src);
			audio.push(this);
		}
	} as unknown as typeof Audio;

	window.fetch = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input, window.location.href);
		if (!url.pathname.startsWith(`${apiPrefix}/`)) return originalFetch(input, init);
		init?.signal?.throwIfAborted();
		if (url.pathname === `${apiPrefix}/auth/session`) return Response.json({ user: null });
		if (url.pathname === bookPath) return Response.json(manifest);
		if (
			url.pathname.startsWith(`${bookPath}/sections/`) &&
			url.searchParams.get("rendition") === rendition &&
			url.searchParams.get("build") === build
		) {
			const chapter = Number(url.pathname.split("/").at(-1));
			if (chapter === 1 || chapter === 2) {
				sectionRequests.push(chapter);
				if (chapter === 2 && secondChapterFails) {
					return Response.json(
						{ error: { message: "Temporary chapter failure" } },
						{ status: 503 },
					);
				}
				return Response.json(sectionResponse(chapter));
			}
		}
		return Response.json(
			{ error: { message: "Unexpected reader fixture request" } },
			{ status: 404 },
		);
	};

	return {
		sectionRequests,
		secondAudioRequests,
		chapterAudio: (chapter: number) =>
			audio.findLast((element) => isChapterAudio(element.src, chapter)),
		allowSecondChapter: () => {
			secondChapterFails = false;
		},
		allowSecondAudio: () => {
			secondAudioFails = false;
		},
		cleanup: () => {
			window.Audio = originalAudio;
			window.fetch = originalFetch;
		},
	};
}
