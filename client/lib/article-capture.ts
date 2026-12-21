export const ARTICLE_CAPTURE_MARKER = "OpenShelf article v1\n";
export const MAX_ARTICLE_BYTES = 1024 * 1024;
export const MAX_ARTICLE_TEXT = 200_000;

export type ProseKind = "heading" | "paragraph" | "caption";
export type ArticleBlock =
	| { id: string; type: ProseKind; text: string; linked_chars?: string }
	| { id: string; type: "list"; items: string[]; linked_chars?: string }
	| { id: string; type: "table"; columns: string[]; rows: string[][] };

export type ArticleCapture = {
	title: string;
	author?: string;
	language: "en" | "zh";
	source_url: string;
	captured_at: string;
	blocks: ArticleBlock[];
};

export function singleLine(value: string): string {
	return value.replace(/[\r\n\t]+/g, " ").trim();
}

function record(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function onlyKeys(value: object, allowed: string[]): boolean {
	return Object.keys(value).every((key) => allowed.includes(key));
}

export function articleUrl(value: string): URL | null {
	try {
		const url = new URL(value);
		return /^https?:\/\/[^/?#@]+(?:[/?#]|$)/iu.test(value) &&
			!/[\s\\]/u.test(value) &&
			url.hostname &&
			!url.username &&
			!url.password
			? url
			: null;
	} catch {
		return null;
	}
}

function plainText(value: unknown, max: number, empty = false): value is string {
	// Prevent markup, control characters and unpaired UTF-16 surrogates.
	return (
		typeof value === "string" &&
		value.length <= max &&
		(empty || !!value.trim()) &&
		// biome-ignore lint/suspicious/noControlCharactersInRegex: This is the closed text format.
		!/[\u0000-\u001f\u007f-\u009f\uD800-\uDFFF\uFFFE\uFFFF]|<(?:\/?[A-Za-z][^<>]*>|[!?])/u.test(
			value,
		)
	);
}

function textArray(value: unknown, count: number, max: number, empty = false): value is string[] {
	return (
		Array.isArray(value) &&
		value.length > 0 &&
		value.length <= count &&
		value.every((entry) => plainText(entry, max, empty))
	);
}

function allowedLinks(count: unknown, length: number): boolean {
	return (
		count === undefined ||
		(typeof count === "string" && /^\d+$/.test(count) && Number(count) <= length)
	);
}

export function validateArticle(value: unknown): asserts value is ArticleCapture {
	const article = record(value);
	if (
		!article ||
		!onlyKeys(article, ["title", "author", "language", "source_url", "captured_at", "blocks"])
	) {
		throw new Error("Paste a complete OpenShelf capture or paste the article as plain text.");
	}
	if (!plainText(article.title, 300)) throw new Error("Enter a title of up to 300 characters.");
	if (article.author !== undefined && !plainText(article.author, 200)) {
		throw new Error("Enter a byline of up to 200 characters or leave it blank.");
	}
	if (article.language !== "en" && article.language !== "zh") {
		throw new Error("Choose English or Mandarin.");
	}
	if (!plainText(article.source_url, 2048) || !articleUrl(article.source_url)) {
		throw new Error("Enter an HTTP or HTTPS source URL without sign-in credentials.");
	}
	if (
		!plainText(article.captured_at, 29) ||
		!/^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
			article.captured_at,
		) ||
		!Number.isFinite(Date.parse(article.captured_at)) ||
		new Date(article.captured_at).getUTCFullYear() < 1 ||
		new Date(article.captured_at).getUTCFullYear() > 9999
	) {
		throw new Error("The capture date is invalid. Capture the article again.");
	}
	if (!Array.isArray(article.blocks) || article.blocks.length < 1 || article.blocks.length > 1000) {
		throw new Error("An article must have between 1 and 1,000 blocks.");
	}
	const ids = new Set<string>();
	let tableCount = 0;
	let length =
		article.title.length +
		(article.author?.length ?? 0) +
		article.language.length +
		article.source_url.length +
		article.captured_at.length;
	for (const [index, candidate] of article.blocks.entries()) {
		const block = record(candidate);
		const invalid = new Error(
			`Block ${index + 1} has invalid or oversized content. Review its text and table cells.`,
		);
		if (
			!block ||
			typeof block.id !== "string" ||
			!/^[a-zA-Z0-9_-]{1,48}$/.test(block.id) ||
			ids.has(block.id)
		)
			throw invalid;
		ids.add(block.id);
		let size: number;
		switch (block.type) {
			case "heading":
			case "paragraph":
			case "caption":
				if (
					!plainText(block.text, 8000) ||
					!onlyKeys(block, ["id", "type", "text", "linked_chars"])
				)
					throw invalid;
				size = block.text.length;
				break;
			case "list":
				if (
					!textArray(block.items, 100, 8000) ||
					!onlyKeys(block, ["id", "type", "items", "linked_chars"])
				)
					throw invalid;
				size = block.items.reduce((sum, text) => sum + text.length, 0);
				break;
			case "table": {
				const { columns, rows } = block;
				if (
					!textArray(columns, 12, 80) ||
					!Array.isArray(rows) ||
					rows.length < 1 ||
					rows.length > 100 ||
					!rows.every(
						(row) => textArray(row, columns.length, 512, true) && row.length === columns.length,
					) ||
					!onlyKeys(block, ["id", "type", "columns", "rows"])
				)
					throw invalid;
				tableCount += 1;
				size = [...columns, ...rows.flat()].reduce((sum, cell) => sum + cell.length, 0);
				break;
			}
			default:
				throw invalid;
		}
		if (size > 8000 || !allowedLinks(block.linked_chars, size)) throw invalid;
		length +=
			size +
			block.id.length +
			block.type.length +
			(typeof block.linked_chars === "string" ? block.linked_chars.length : 0);
	}
	if (
		tableCount > 10 ||
		length > MAX_ARTICLE_TEXT ||
		new TextEncoder().encode(JSON.stringify(article)).length > MAX_ARTICLE_BYTES
	) {
		throw new Error("Use at most 10 tables and 200,000 characters per article.");
	}
}

export function parseArticlePaste(input: string): ArticleCapture {
	if (
		input.length > MAX_ARTICLE_BYTES ||
		new TextEncoder().encode(input).length > MAX_ARTICLE_BYTES
	) {
		throw new Error("The pasted capture exceeds 1 MiB.");
	}
	if (input.startsWith(ARTICLE_CAPTURE_MARKER)) {
		let value: unknown;
		try {
			value = JSON.parse(input.slice(ARTICLE_CAPTURE_MARKER.length));
		} catch {
			throw new Error("This OpenShelf capture is incomplete. Copy it again.");
		}
		validateArticle(value);
		return { ...value, captured_at: new Date(value.captured_at).toISOString() };
	}
	const text = input.trim().replace(/\r\n?/g, "\n");
	if (!text || isUrlOnly(text)) {
		throw new Error("Paste article text or a capture. A link alone cannot supply article text.");
	}
	if (text.length > MAX_ARTICLE_TEXT) throw new Error("Paste up to 200,000 characters.");
	const blocks: ArticleBlock[] = text.split(/\n(?:[\t ]*\n)+/).map((paragraph, index) => ({
		id: `pasted-${index + 1}`,
		type: "paragraph",
		text: singleLine(paragraph),
	}));
	if (
		blocks.length > 1000 ||
		blocks.some((block) => block.type === "paragraph" && !plainText(block.text, 8000))
	) {
		throw new Error("Use plain text with up to 1,000 paragraphs of 8,000 characters each.");
	}
	return {
		title: "",
		source_url: "",
		language: "en",
		captured_at: new Date().toISOString(),
		blocks,
	};
}

export function splitArticleTable(
	input: string,
	delimiter: "\t" | "|",
	id: string,
): Extract<ArticleBlock, { type: "table" }> {
	if (input.length > 12_000) throw new Error("The pasted table is too large.");
	const lines = input.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
	const [columns, ...rows] = lines.map((line) => line.split(delimiter).map((cell) => cell.trim()));
	if (
		!textArray(columns, 12, 80) ||
		rows.length < 1 ||
		rows.length > 100 ||
		!rows.every(
			(row) => textArray(row, columns.length, 512, true) && row.length === columns.length,
		) ||
		[...columns, ...rows.flat()].reduce((size, cell) => size + cell.length, 0) > 8000
	) {
		throw new Error(
			"Use 1–12 named columns, 1–100 data rows, and the same number of cells on every row.",
		);
	}
	return { id, type: "table", columns, rows };
}

export function articleFromShare(
	payloads: readonly { shareType?: string; mimeType?: string; value?: string }[],
): { kind: "text"; text: string } | { kind: "url" | "unsupported" | "empty" } {
	const text = payloads.find(
		(payload) =>
			payload.shareType === "text" &&
			(!payload.mimeType || payload.mimeType === "text/plain") &&
			!!payload.value &&
			payload.value.length <= MAX_ARTICLE_BYTES &&
			!!payload.value.trim() &&
			!isUrlOnly(payload.value.trim()),
	)?.value;
	if (text) return { kind: "text", text };
	if (
		payloads.some(
			(payload) =>
				payload.shareType === "url" ||
				(payload.shareType === "text" && !!payload.value && isUrlOnly(payload.value.trim())),
		)
	) {
		return { kind: "url" };
	}
	return { kind: payloads.length ? "unsupported" : "empty" };
}

function isUrlOnly(value: string): boolean {
	return /^https?:\/\/\S+$/i.test(value);
}
