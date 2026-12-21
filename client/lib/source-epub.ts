import { unzipSync, strFromU8 } from "fflate";
import { XMLParser } from "fast-xml-parser";

interface SourceSectionMetadata {
	title: string;
	language?: "en" | "zh";
}

export type SourceSection = (SourceSectionMetadata & {
	blocks: (string | SourceTable)[];
	document?: undefined;
}) | SourceDocumentSection;

export interface SourceDocumentSection extends SourceSectionMetadata {
	document: "pdf" | "docx";
	blocks: SourceDocumentBlock[];
}

export interface SourceTable {
	columns: string[];
	rows: string[][];
	note: string[];
	headerless?: true;
}

export interface SourceRun {
	text: string;
	bold?: boolean;
	italic?: boolean;
	highlight?: boolean;
}

export type SourceDocumentBlock =
	| { kind: "paragraph" | "quote" | "caption" | "footnote" | "sidebar"; lines: SourceRun[][] }
	| { kind: "heading"; level: number; lines: SourceRun[][] }
	| { kind: "list"; labels?: number[]; lines: SourceRun[][] }
	| { kind: "pagebreak"; label?: string }
	| { kind: "table"; table: SourceTable };

type XhtmlNode = Record<string, XhtmlNode[] | string | Record<string, string>>;
type TextBlock = { raw: string; pre: boolean };
type ArticleTable = Omit<SourceTable, "note"> & { note: TextBlock[] };

const xml = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, htmlEntities: true });
const list = <T>(value: T | T[] | undefined): T[] =>
	value === undefined ? [] : Array.isArray(value) ? value : [value];

// EPUB XHTML is data only: never inject HTML or execute scripts in the reader.
export function parseSourceEpub(bytes: Uint8Array, languageHint?: string): SourceSection[] {
	if (bytes.length > 32 * 1024 * 1024) throw new Error("This EPUB is too large to open here.");
	let expanded = 0;
	const files = unzipSync(bytes, {
		filter: (entry) => {
			expanded += entry.originalSize;
			if (expanded > 64 * 1024 * 1024) throw new Error("This EPUB is too large to open here.");
			return /\.(xml|opf|xhtml|html|htm)$/i.test(entry.name);
		},
	});
	const read = (path: string) => {
		if (!files[path]) throw new Error("This EPUB is missing its reading content.");
		return strFromU8(files[path]);
	};
	const container = xml.parse(read("META-INF/container.xml"));
	const opfPath = list<any>(container.container?.rootfiles?.rootfile)[0]?.["@_full-path"];
	if (!opfPath) throw new Error("This EPUB has no reading order.");
	const pkg = xml.parse(read(opfPath)).package;
	const language = (value: unknown): "en" | "zh" | undefined => {
		const code = String(value ?? "")
			.toLowerCase()
			.split(/[-_]/)[0];
		return code === "zh" || code === "en" ? code : undefined;
	};
	const opfLanguage = list<any>(pkg.metadata?.language)[0];
	const bookLanguage =
		language(typeof opfLanguage === "object" ? opfLanguage?.["#text"] : opfLanguage) ??
		language(languageHint);
	const items = list<any>(pkg.manifest?.item);
	const base = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/") + 1) : "";
	const resolve = (href: string) => {
		const parts: string[] = [];
		for (const part of (base + decodeURIComponent(href.split("#")[0])).split("/")) {
			if (part === "..") parts.pop();
			else if (part && part !== ".") parts.push(part);
		}
		return parts.join("/");
	};
	const textParser = new XMLParser({
		ignoreAttributes: (name) =>
			![
				"data-article-table",
				"data-article-table-note",
				"data-document-sidebar",
				"data-openshelf-document",
				"aria-describedby",
				"aria-label",
				"role",
				"start",
				"title",
				"type",
				"id",
				"value",
			].includes(name),
		removeNSPrefix: true,
		preserveOrder: true,
		parseTagValue: false,
		trimValues: false,
		htmlEntities: true,
	});
	function text(nodes: XhtmlNode[]): string {
		return nodes
			.map((node) =>
				Object.entries(node)
					.map(([key, value]) => {
						if (["script", "style"].includes(key)) return "";
						// NUL is not legal XML text; use it only as an internal explicit-break marker.
						if (key === "br") return "\0";
						return key === "#text" ? String(value) : Array.isArray(value) ? text(value) : "";
					})
					.join(""),
			)
			.join("");
	}
	function children(nodes: XhtmlNode[], tag: string): XhtmlNode[][] {
		return nodes.flatMap((node) => {
			const content = node[tag];
			return Array.isArray(content) ? [content] : [];
		});
	}
	function attribute(node: XhtmlNode, name: string) {
		const attributes = node[":@"];
		if (attributes && typeof attributes === "object" && !Array.isArray(attributes)) {
			return attributes[`@_${name}`];
		}
	}
	function documentRoot(nodes: XhtmlNode[]): { format: "pdf" | "docx"; nodes: XhtmlNode[] } | undefined {
		for (const node of nodes) {
			const format = attribute(node, "data-openshelf-document");
			if ((format === "pdf" || format === "docx") && Array.isArray(node.section)) {
				return { format, nodes: node.section };
			}
			for (const tag of ["html", "body"]) {
				const content = node[tag];
				if (Array.isArray(content)) {
					const root = documentRoot(content);
					if (root) return root;
				}
			}
		}
	}
	function inlineRuns(nodes: XhtmlNode[], marks: Omit<SourceRun, "text"> = {}): SourceRun[] {
		return nodes.flatMap((node) =>
			Object.entries(node).flatMap(([tag, value]): SourceRun[] => {
				if (["script", "style", "iframe", "object"].includes(tag)) return [];
				if (tag === "#text") return [{ ...marks, text: String(value) }];
				if (tag === "br") return [{ ...marks, text: "\0" }];
				if (!Array.isArray(value)) return [];
				if (tag === "strong" || tag === "b") return inlineRuns(value, { ...marks, bold: true });
				if (tag === "em" || tag === "i") return inlineRuns(value, { ...marks, italic: true });
				if (tag === "mark") return inlineRuns(value, { ...marks, highlight: true });
				return inlineRuns(value, marks);
			}),
		);
	}
	function documentLine(nodes: XhtmlNode[]): SourceRun[] {
		const output: SourceRun[] = [];
		let afterSpace = true;
		for (const run of inlineRuns(nodes)) {
			let value = run.text.replace(/[ \t\r\n]+/g, " ");
			if (afterSpace) value = value.replace(/^ /, "");
			if (!value) continue;
			afterSpace = value.endsWith(" ");
			output.push({ ...run, text: value.replaceAll("\0", "\n") });
		}
		const last = output.at(-1);
		if (last) last.text = last.text.replace(/ $/, "");
		return output.filter((run) => run.text.length);
	}
	function articleTable(figure: XhtmlNode[], document = false): ArticleTable | undefined {
		const table = figure.find((node) => Array.isArray(node.table));
		if (!table || !Array.isArray(table.table)) return;
		const noteId = attribute(table, "aria-describedby");
		if (!noteId) return;
		const noteContainer = figure.find(
			(node) =>
				Array.isArray(node.div) &&
				attribute(node, "data-article-table-note") !== undefined &&
				attribute(node, "id") === noteId,
		);
		if (!Array.isArray(noteContainer?.div)) return;

		const headerRows = children(table.table, "thead").flatMap((group) => children(group, "tr"));
		const bodyRows = children(table.table, "tbody").flatMap((group) => children(group, "tr"));
		if (document) {
			if (headerRows.length > 1 || bodyRows.length > 1000) return;
		} else if (headerRows.length !== 1 || !bodyRows.length || bodyRows.length > 100) return;
		const cellText = (cell: XhtmlNode[]) => text(cell).replaceAll("\0", "\n");
		const rows = bodyRows.map((row) => children(row, "td").map(cellText));
		const headerless = !headerRows.length;
		const columns = headerless ? (rows[0] ?? []).map(() => "") : children(headerRows[0], "th").map(cellText);
		if (!columns.length || columns.length > (document ? 128 : 12)) return;
		if (!document && columns.some((column) => !column.trim())) return;
		if (rows.some((row) => row.length !== columns.length)) return;

		const note = children(noteContainer.div, "p")
			.map((paragraph) => ({ raw: text(paragraph), pre: false }))
			.filter((paragraph) => paragraph.raw.trim());
		if (note.length) return { columns, rows, note, ...(headerless ? { headerless: true } : {}) };
	}
	function blocks(nodes: XhtmlNode[], output: (TextBlock | ArticleTable)[]) {
		for (const node of nodes)
			for (const [key, value] of Object.entries(node)) {
				if (["script", "style"].includes(key)) continue;
				if (Array.isArray(value)) {
					if (key === "figure" && attribute(node, "data-article-table") !== undefined) {
						const table = articleTable(value);
						if (table) {
							output.push(table);
							continue;
						}
					}
					if (/^(p|h[1-6]|li|blockquote|pre)$/.test(key)) {
						const raw = text(value);
						if (raw.trim()) output.push({ raw, pre: key === "pre" });
					} else blocks(value, output);
				}
			}
	}
	function paragraphs(raw: string, chinese: boolean, pre: boolean): string[] {
		if (pre)
			return [
				raw
					.replace(/\r\n?/g, "\n")
					.replaceAll("\0", "\n")
					.replace(/^[\r\n]+|[\r\n]+$/g, ""),
			];
		if (!chinese)
			return [
				raw
					.replace(/[ \t\r\n]+/g, " ")
					.trim()
					.replaceAll("\0", "\n"),
			];
		const cjk = /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u;
		// Legacy text-derived EPUBs put many indented Chinese paragraphs inside one <p>.
		return raw
			.replace(/\r\n?/g, "\n")
			.replace(/(^|\n)([—─_=*-]{4,})\n/g, "$1$2\n\n")
			.split(/\n(?=[\u3000]|[ \t]{2,}\S)|\n{2,}/u)
			.map((part) =>
				part
					.replace(/[ \t]*\n[ \t]*/g, (match, offset, whole) =>
						cjk.test(whole[offset - 1] ?? "") || cjk.test(whole[offset + match.length] ?? "")
							? ""
							: " ",
					)
					.replace(/^[ \t]+|[ \t]+$/g, "")
					.replaceAll("\0", "\n"),
			)
			.filter((part) => part.trim().length > 0);
	}
	function documentBlocks(nodes: XhtmlNode[], chinese: boolean): SourceDocumentBlock[] {
		const output: SourceDocumentBlock[] = [];
		for (const node of nodes) {
			for (const [tag, value] of Object.entries(node)) {
				if (!Array.isArray(value) || ["script", "style", "iframe", "object"].includes(tag)) continue;
				const types = attribute(node, "type")?.split(/\s+/) ?? [];
				if (attribute(node, "role") === "doc-pagebreak" || types.includes("pagebreak")) {
					const label = attribute(node, "aria-label") || attribute(node, "title") || text(value).trim();
					output.push({ kind: "pagebreak", ...(label ? { label } : {}) });
					continue;
				}
				if (tag === "figure" && attribute(node, "data-article-table") !== undefined) {
					const table = articleTable(value, true);
					if (table) {
						output.push({
							kind: "table",
							table: { ...table, note: table.note.flatMap((line) => paragraphs(line.raw, chinese, false)) },
						});
						continue;
					}
				}
				if (tag === "ul" || tag === "ol") {
					const lines: SourceRun[][] = [];
					const labels = tag === "ol" ? [] as number[] : undefined;
					const listNumber = (value: string | undefined) => value && /^\d{1,6}$/.test(value) ? Number(value) : undefined;
					let number = listNumber(attribute(node, "start")) ?? 1;
					for (const item of value) {
						if (!Array.isArray(item.li)) continue;
						const line = documentLine(item.li);
						if (!line.length) continue;
						lines.push(line);
						number = listNumber(attribute(item, "value")) ?? number;
						labels?.push(number++);
					}
					if (lines.length) output.push({ kind: "list", ...(labels ? { labels } : {}), lines });
					continue;
				}
				const isHeading = /^h[1-6]$/.test(tag);
				if (!isHeading && !["p", "blockquote", "figcaption", "aside"].includes(tag)) {
					output.push(...documentBlocks(value, chinese));
					continue;
				}
				const ownedLines = tag === "blockquote" || tag === "aside" ? children(value, "p") : [];
				const lines = (ownedLines.length ? ownedLines : [value]).map(documentLine).filter((line) => line.length);
				if (!lines.length) continue;
				if (isHeading) {
					output.push({ kind: "heading", level: Number(tag[1]), lines });
				} else {
					const kind = tag === "blockquote" ? "quote" : tag === "figcaption" ? "caption" :
						tag === "aside" ? (types.includes("footnote") || types.includes("endnote") ? "footnote" : "sidebar") : "paragraph";
					output.push({ kind, lines });
				}
			}
		}
		return output;
	}
	const sections = list<any>(pkg.spine?.itemref)
		.filter((ref) => ref["@_linear"] !== "no")
		.map((ref) => {
			const item = items.find((item) => item["@_id"] === ref["@_idref"]);
			if (!item) throw new Error("This EPUB has an incomplete reading order.");
			const content: (TextBlock | ArticleTable)[] = [];
			const nodes: XhtmlNode[] = textParser.parse(read(resolve(item["@_href"])));
			const root = documentRoot(nodes);
			if (!root || !bookLanguage) blocks(root?.nodes ?? nodes, content);
			const allText = content
				.flatMap((block) => ("raw" in block ? block.raw : block.note.map((line) => line.raw)))
				.join("");
			const inferred =
				(allText.match(/\p{Script=Han}/gu)?.length ?? 0) > (allText.match(/[a-z]/gi)?.length ?? 0);
			const sectionLanguage = bookLanguage ?? (inferred ? "zh" : undefined);
			if (root) {
				const readingBlocks = documentBlocks(root.nodes, sectionLanguage === "zh");
				const heading = readingBlocks.find((block) => block.kind === "heading");
				return {
					title: heading?.lines[0]?.map((run) => run.text).join("") ?? "Section",
					blocks: readingBlocks,
					language: sectionLanguage,
					document: root.format,
				};
			}
			const normalize = (block: TextBlock) =>
				paragraphs(block.raw, sectionLanguage === "zh", block.pre);
			const readingBlocks = content.flatMap<string | SourceTable>((block) =>
				"raw" in block ? normalize(block) : [{ ...block, note: block.note.flatMap(normalize) }],
			);
			return {
				title: readingBlocks.find((block) => typeof block === "string") ?? "Section",
				blocks: readingBlocks,
				...(sectionLanguage ? { language: sectionLanguage } : {}),
			};
		})
		.filter((section) => section.blocks.length);
	if (!sections.length) throw new Error("No readable text found in this EPUB.");
	return sections;
}
