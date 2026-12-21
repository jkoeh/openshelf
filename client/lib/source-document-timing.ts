import type { SectionResponse } from "../types";
import { alignedTextParts } from "./aligned-text";
import type { SourceDocumentSection } from "./source-epub";

export interface SourceWordRange {
	start: number;
	end: number;
	wordIndex: number;
}

export interface SourceBlockTiming {
	lines: SourceWordRange[][];
	chunkIndexes: number[];
}

// The parser and chunker can change whitespace at inline and paragraph boundaries.
const nonSpokenFormatting = /[\s\u200b\u200c\u200d\u2060]/g;
const compact = (text: string) => text.replace(nonSpokenFormatting, "");

export function sourceDocumentTiming(
	document: SourceDocumentSection,
	section: SectionResponse,
): SourceBlockTiming[] | undefined {
	const heading = compact(document.title);
	const { display_label, display_title } = section.heading;
	if (!heading || ![display_label, display_title, display_label + display_title].some(
		(text) => compact(text) === heading,
	)) return;

	let chapterHeading = false;
	const spokenLines = document.blocks.map((block) => {
		if (block.kind === "footnote" || block.kind === "pagebreak") return [];
		if (block.kind === "heading" && !chapterHeading) {
			chapterHeading = true;
			return [];
		}
		if (block.kind === "table") return block.table.note;
		return block.lines.map((line) => line.map((run) => run.text).join(""));
	});
	if (compact(spokenLines.flat().join("")) !== compact(section.chunks.join(""))) return;

	const wordsByChunk = section.chunks.map(() => [] as { word: string; index: number }[]);
	section.words?.forEach((word, index) => {
		if (word.region === "body" && word.chunk_idx !== null) {
			wordsByChunk[word.chunk_idx]?.push({ word: word.word, index });
		}
	});
	const ranges: SourceWordRange[] = [];
	const chunkAnchors: { offset: number; index: number }[] = [];
	let offset = 0;
	section.chunks.forEach((chunk, index) => {
		if (!compact(chunk)) return;
		chunkAnchors.push({ offset, index });
		for (const part of alignedTextParts(chunk, wordsByChunk[index])) {
			const end = offset + compact(part.text).length;
			if (part.index !== undefined && offset < end) {
				ranges.push({ start: offset, end, wordIndex: part.index });
			}
			offset = end;
		}
	});

	let position = 0;
	let nextRange = 0;
	let nextAnchor = 0;
	return spokenLines.map((lines) => {
		const chunkIndexes: number[] = [];
		return {
			chunkIndexes,
			lines: lines.map((line) => {
				const offsets = Array.from(line.matchAll(/[^\s\u200b\u200c\u200d\u2060]/g), (match) => match.index);
				if (!offsets.length) return [];
				const lineEnd = position + offsets.length;
				while (nextAnchor < chunkAnchors.length && chunkAnchors[nextAnchor].offset < lineEnd) {
					chunkIndexes.push(chunkAnchors[nextAnchor++].index);
				}
				const lineRanges: SourceWordRange[] = [];
				for (let index = nextRange; index < ranges.length && ranges[index].start < lineEnd; index++) {
					const range = ranges[index];
					if (range.end > position) {
						lineRanges.push({
							start: offsets[Math.max(0, range.start - position)],
							end: offsets[Math.min(offsets.length, range.end - position) - 1] + 1,
							wordIndex: range.wordIndex,
						});
					}
					if (range.end <= lineEnd) nextRange = index + 1;
				}
				position = lineEnd;
				return lineRanges;
			}),
		};
	});
}
