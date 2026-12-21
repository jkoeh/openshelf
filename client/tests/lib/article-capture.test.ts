import { describe, expect, it } from "vitest";
import { articleFromShare, parseArticlePaste, validateArticle } from "../../lib/article-capture";

describe("article capture paste and native share handoff", () => {
	it("keeps plain text and marked captures available for explicit clipboard handoff", () => {
		const text = "First paragraph.\n\nSecond paragraph.";
		expect(articleFromShare([{ shareType: "text", mimeType: "text/plain", value: text }])).toEqual({
			kind: "text",
			text,
		});
		expect(parseArticlePaste(text).blocks).toEqual([
			{ id: "pasted-1", type: "paragraph", text: "First paragraph." },
			{ id: "pasted-2", type: "paragraph", text: "Second paragraph." },
		]);
		const capture = "OpenShelf article v1\n{}";
		expect(articleFromShare([{ shareType: "text", value: capture }])).toEqual({
			kind: "text",
			text: capture,
		});
		expect(() => parseArticlePaste(capture)).toThrow();
	});

	it("requires a second step for links and ignores files and HTML", () => {
		expect(articleFromShare([{ shareType: "url", value: "https://example.test/article" }])).toEqual(
			{ kind: "url" },
		);
		expect(
			articleFromShare([{ shareType: "text", value: "https://example.test/article" }]),
		).toEqual({ kind: "url" });
		expect(articleFromShare([{ shareType: "file", value: "file:///private/article" }])).toEqual({
			kind: "unsupported",
		});
		expect(
			articleFromShare([{ shareType: "text", mimeType: "text/html", value: "<b>Article</b>" }]),
		).toEqual({ kind: "unsupported" });
		expect(() => parseArticlePaste("<script>example</script>")).toThrow(/plain text/);
	});

	it("accepts ordinary comparison text and valid Unicode while rejecting markup and controls", () => {
		const article = {
			title: "🎧 Drying methods",
			source_url: "https://example.test/drying",
			captured_at: "2027-01-04T14:00:00.000Z",
			language: "en",
			blocks: [{ id: "one", type: "paragraph", text: "3 < 5 and 8 > 3" }],
		};
		expect(() => validateArticle(article)).not.toThrow();
		for (const text of ["<b>text</b>", "Nul\0byte", "Lone \uD800"]) {
			expect(() =>
				validateArticle({ ...article, blocks: [{ ...article.blocks[0], text }] }),
			).toThrow(/Block 1/);
		}
	});
});
