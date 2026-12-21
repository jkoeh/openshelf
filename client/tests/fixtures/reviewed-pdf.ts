import { strToU8, zipSync } from "fflate";

export function semanticDocumentFixture(language: "en" | "zh", format: "pdf" | "docx", chapters: string[]) {
	const items = chapters.map((_, index) => `<item id="chapter-${index}" href="chapter-${index}.xhtml"/>`);
	const refs = chapters.map((_, index) => `<itemref idref="chapter-${index}"/>`);
	return zipSync({
		"META-INF/container.xml": strToU8('<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>'),
		"book.opf": strToU8(`<package><metadata><language>${language}</language></metadata><manifest>${items.join("")}</manifest><spine>${refs.join("")}</spine></package>`),
		...Object.fromEntries(chapters.map((body, index) => [
			`chapter-${index}.xhtml`,
			strToU8(`<html xmlns:epub="http://www.idpf.org/2007/ops"><body><section epub:type="chapter" data-openshelf-document="${format}">${body}</section></body></html>`),
		])),
	});
}

export function reviewedPdfFixture(language: "en" | "zh") {
	const text = language === "zh" ? {
		heading: "讀書筆記", subheading: "第一節", intro: "先讀", bold: "合", wordRest: "奏",
		italic: "很", mark: "清楚", end: "。", quote: "保留原句。", item: "從此開始。",
		caption: "圖一說明。", sidebar: "補充說明。", page: "第 2 頁", footnote: "原文的註腳。",
		column: "項目", cell: "原稿", note: "表格有一行。", next: "後記", last: "第二章的文字。",
	} : {
		heading: "Reading notes", subheading: "At the beginning", intro: "Read the ", bold: "note", wordRest: "book",
		italic: " very ", mark: "closely", end: ".", quote: "Keep the original sentence.", item: "Start here.",
		caption: "Figure one caption.", sidebar: "More context.", page: "Page 2", footnote: "A note from the author.",
		column: "Title", cell: "First draft", note: "The table has one row.", next: "Afterword", last: "Second chapter text.",
	};
	const { heading, subheading, intro, bold, wordRest, italic, mark, end, quote, item, caption, sidebar, page, footnote, column, cell, note, next, last } = text;
	const epub = semanticDocumentFixture(language, "pdf", [
		`<h1><span id="document-heading-1"></span>${heading}</h1><h2>${subheading}</h2>
			<p>${intro}<strong>${bold}</strong>${wordRest}<em>${italic}<mark>${mark}</mark></em>${end}</p>
			<blockquote><p>${quote}</p></blockquote><ul><li>${item}</li></ul>
			<span epub:type="pagebreak" role="doc-pagebreak" aria-label="${page}"></span>
			<figure><figcaption>${caption}</figcaption></figure>
			<aside data-document-sidebar=""><p>${sidebar}</p></aside>
			<aside epub:type="footnote"><p>${footnote}</p></aside>
			<figure data-article-table=""><table aria-describedby="table-note">
				<thead><tr><th>${column}</th></tr></thead><tbody><tr><td>${cell}</td></tr></tbody>
			</table><div id="table-note" data-article-table-note=""><p data-article-note-line="">${note}</p></div></figure>`,
		`<h1>${next}</h1><p>${last}</p>`,
	]);
	return { text, epub, chunks: [subheading, `${intro}${bold}${wordRest}${italic}${mark}${end}`, quote, `${item} ${caption}`, sidebar, note] };
}
