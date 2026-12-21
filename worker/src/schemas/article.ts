import { z } from "@hono/zod-openapi";

export const ARTICLE_VERSION = 1;
export const MAX_ARTICLE_BYTES = 1024 * 1024;
const MAX_BLOCK_UNITS = 8000;
const MAX_CAPTURE_UNITS = 200_000;
const MAX_TABLES = 10;
const MAX_COLUMNS = 12;
const MAX_ROWS = 100;
const unsafeText = /[\p{Cc}\p{Cs}\uFFFE\uFFFF]|<(?:\/?[A-Za-z][^<>]*>|!|\?)/u;

const text = (max: number, allowBlank = false) =>
	z
		.string()
		.max(max)
		.refine((value) => !unsafeText.test(value) && (allowBlank || !!value.trim()), {
			message: "Use plain text without control characters",
		});

// Stop before nested validation when a collection already exceeds its limit.
function boundedArray<T extends z.ZodTypeAny>(item: T, max: number) {
	return z.preprocess((value, ctx) => {
		if (Array.isArray(value) && value.length > max) {
			ctx.addIssue({ code: "custom", message: `At most ${max} entries are allowed`, fatal: true });
		}
		return value;
	}, z.array(item).min(1).max(max));
}

const id = z.string().regex(/^[A-Za-z0-9_-]{1,48}$/u);
const linkedChars = z
	.string()
	.regex(/^[0-9]+$/u)
	.openapi({ description: "Decimal count of visible linked UTF-16 units" })
	.optional();
const prose = <T extends "heading" | "paragraph" | "caption">(type: T) =>
	z
		.object({ id, type: z.literal(type), text: text(MAX_BLOCK_UNITS), linked_chars: linkedChars })
		.strict();
const articleBlock = z.discriminatedUnion("type", [
	prose("heading"),
	prose("paragraph"),
	prose("caption"),
	z
		.object({
			id,
			type: z.literal("list"),
			items: boundedArray(text(MAX_BLOCK_UNITS), 100),
			linked_chars: linkedChars,
		})
		.strict(),
	z
		.object({
			id,
			type: z.literal("table"),
			columns: boundedArray(text(80), MAX_COLUMNS),
			rows: boundedArray(boundedArray(text(512, true), MAX_COLUMNS), MAX_ROWS),
		})
		.strict(),
]);

const timestamp = z
	.string()
	.max(29)
	.datetime({ offset: true })
	.regex(
		/^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u,
	)
	.refine(
		(value) => {
			const parsed = new Date(value);
			const year = parsed.getUTCFullYear();
			return year >= 1 && year <= 9999;
		},
		{ message: "Use an RFC 3339 timestamp with a timezone" },
	);

const sourceUrl = text(2048).refine(
	(value) => {
		if (!/^https?:\/\/[^/?#@]+(?:[/?#]|$)/iu.test(value) || /[\s\\]/u.test(value)) return false;
		try {
			const url = new URL(value);
			return !!url.hostname && !url.username && !url.password;
		} catch {
			return false;
		}
	},
	{ message: "Use an HTTP or HTTPS attribution URL without credentials" },
);

export const ArticleCapture = z
	.object({
		title: text(300),
		author: text(200).optional(),
		language: z.enum(["en", "zh"]),
		source_url: sourceUrl,
		captured_at: timestamp,
		blocks: boundedArray(articleBlock, 1000),
	})
	.strict()
	.superRefine((capture, ctx) => {
		const invalid = (path: (string | number)[], message: string) => {
			ctx.addIssue({ code: "custom", path, message });
		};
		const ids = new Set<string>();
		let tables = 0;
		let units =
			capture.title.length +
			(capture.author?.length ?? 0) +
			capture.language.length +
			capture.source_url.length +
			capture.captured_at.length;
		for (const [index, block] of capture.blocks.entries()) {
			const path = ["blocks", index];
			if (ids.has(block.id)) invalid([...path, "id"], "Block IDs must be unique");
			ids.add(block.id);

			let visible: number;
			let linked = 0;
			if (block.type === "table") {
				if (++tables > MAX_TABLES) invalid(path, `At most ${MAX_TABLES} tables are allowed`);
				visible = block.columns.reduce((length, header) => length + header.length, 0);
				for (const [rowIndex, row] of block.rows.entries()) {
					if (row.length !== block.columns.length) {
						invalid([...path, "rows", rowIndex], "Row width must match the columns");
					}
					visible += row.reduce((length, cell) => length + cell.length, 0);
				}
			} else {
				visible =
					block.type === "list"
						? block.items.reduce((length, item) => length + item.length, 0)
						: block.text.length;
				if (block.linked_chars !== undefined && Number(block.linked_chars) > visible) {
					invalid([...path, "linked_chars"], "Linked character count exceeds block length");
				}
				linked = block.linked_chars?.length ?? 0;
			}
			if (visible > MAX_BLOCK_UNITS) invalid(path, "Block exceeds the 8,000 character limit");
			units += block.id.length + block.type.length + visible + linked;
		}
		// Canonical UTC milliseconds must fit the same budget on the PC.
		if (units + Math.max(0, 24 - capture.captured_at.length) > MAX_CAPTURE_UNITS) {
			invalid([], "Article exceeds the 200,000 character limit");
		}
	});

// A JSON parser discards duplicate keys, including equivalent escaped keys.
// Track object keys first and leave JSON syntax validation to the native parser.
export function articleJsonIssue(text: string): string | null {
	const containers: (Set<string> | null)[] = [];
	for (let index = 0; index < text.length; index++) {
		const token = text[index];
		if (token === "{" || token === "[") {
			containers.push(token === "{" ? new Set() : null);
			if (containers.length > 5) return "Unsupported article JSON nesting";
		} else if (token === "}" || token === "]") {
			containers.pop();
		} else if (token === '"') {
			const start = index;
			for (index++; index < text.length && text[index] !== '"'; index++) {
				if (text[index] === "\\") index++;
			}
			const keys = containers.at(-1);
			if (!keys) continue;
			let following = index + 1;
			while (/[ \t\r\n]/u.test(text[following] ?? "")) following++;
			if (text[following] !== ":") continue;
			const key = JSON.parse(text.slice(start, index + 1)) as string;
			if (keys.has(key)) return `Duplicate article field at JSON position ${start + 1}`;
			keys.add(key);
		}
	}
	return null;
}
