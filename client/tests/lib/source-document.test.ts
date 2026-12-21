import { describe, expect, it } from "vitest";
import { sourceDocumentTiming } from "../../lib/source-document-timing";
import { parseSourceEpub } from "../../lib/source-epub";
import type { SectionResponse } from "../../types";
import { reviewedPdfFixture, semanticDocumentFixture } from "../fixtures/reviewed-pdf";

describe.each(["en", "zh"] as const)("reviewed %s PDF", (language) => {
	const { text, epub, chunks } = reviewedPdfFixture(language);
	const [chapter, next] = parseSourceEpub(epub);
	if (!chapter.document || !next.document) throw new Error("Expected formatted PDF sections");

	it("keeps semantic structure, text runs and reading order", () => {
		expect(chapter.language).toBe(language);
		expect(chapter.title).toBe(text.heading);
		expect(next.title).toBe(text.next);
		expect(chapter.blocks).toEqual([
			{ kind: "heading", level: 1, lines: [[{ text: text.heading }]] },
			{ kind: "heading", level: 2, lines: [[{ text: text.subheading }]] },
			{ kind: "paragraph", lines: [[
				{ text: text.intro },
				{ text: text.bold, bold: true },
				{ text: text.wordRest },
				{ text: text.italic, italic: true },
				{ text: text.mark, italic: true, highlight: true },
				{ text: text.end },
			]] },
			{ kind: "quote", lines: [[{ text: text.quote }]] },
			{ kind: "list", lines: [[{ text: text.item }]] },
			{ kind: "pagebreak", label: text.page },
			{ kind: "caption", lines: [[{ text: text.caption }]] },
			{ kind: "sidebar", lines: [[{ text: text.sidebar }]] },
			{ kind: "footnote", lines: [[{ text: text.footnote }]] },
			{ kind: "table", table: { columns: [text.column], rows: [[text.cell]], note: [text.note] } },
		]);
	});

	it("projects timing across inline markup and multiple blocks sharing a chunk", () => {
		const word = text.bold + text.wordRest;
		const chapterData: SectionResponse = {
			sequence: 2,
			ordinal: null,
			section_type: "chapter",
			heading: { display_label: "", display_title: text.heading, spoken_text: text.heading },
			chunks: [chunks[0], chunks[1].replace(word, `${text.bold} ${text.wordRest}`), ...chunks.slice(2)],
			word_count: 3,
			words: [
				{ word: text.heading, region: "heading", chunk_idx: null, start: 0, end: 1 },
				{ word: `${text.bold} ${text.wordRest}`, region: "body", chunk_idx: 1, start: 1, end: 2 },
				{ word: text.caption, region: "body", chunk_idx: 3, start: 2, end: 3 },
				{ word: text.note, region: "body", chunk_idx: 5, start: 3, end: 4 },
			],
		};
		const timing = sourceDocumentTiming(chapter, chapterData);
		expect(timing?.[2]).toEqual({
			chunkIndexes: [1],
			lines: [[{ start: text.intro.length, end: text.intro.length + word.length, wordIndex: 1 }]],
		});
		expect(timing?.[4]?.chunkIndexes).toEqual([3]);
		expect(timing?.[5]?.lines).toEqual([]);
		expect(timing?.[6]?.lines).toEqual([[{ start: 0, end: text.caption.length, wordIndex: 2 }]]);
		expect(timing?.[8]?.lines).toEqual([]);
		expect(timing?.[9]?.lines).toEqual([[{ start: 0, end: text.note.length, wordIndex: 3 }]]);
		expect(sourceDocumentTiming(chapter, { ...chapterData, chunks: ["A different build."] })).toBeUndefined();
	});
});

it("retains DOCX numbering and document tables without a header row", () => {
	const [chapter] = parseSourceEpub(semanticDocumentFixture("en", "docx", [
		`<h1>Lab notes</h1><ol start="3"><li>Prepare.</li><li value="9">Measure.</li><li>Record.</li></ol>
		<figure data-article-table=""><table aria-describedby="note">
			<tbody><tr><td>7.00</td><td>Control</td></tr></tbody>
		</table><div id="note" data-article-table-note=""><p data-article-note-line="">One reading.</p></div></figure>`,
	]));
	expect(chapter.document).toBe("docx");
	expect(chapter.blocks.slice(1)).toEqual([
		{ kind: "list", labels: [3, 9, 10], lines: [[{ text: "Prepare." }], [{ text: "Measure." }], [{ text: "Record." }]] },
		{ kind: "table", table: { columns: ["", ""], headerless: true, rows: [["7.00", "Control"]], note: ["One reading."] } },
	]);
});
