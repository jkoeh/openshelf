// The final expression is the result of chrome.scripting.executeScript.
// The bookmarklet embeds this same file as an expression.
(() => {
	const marker = "OpenShelf article v1\n";
	const ignored = new Set([
		"ASIDE",
		"AUDIO",
		"BUTTON",
		"CANVAS",
		"EMBED",
		"FOOTER",
		"FORM",
		"IFRAME",
		"IMG",
		"INPUT",
		"MATH",
		"NAV",
		"NOSCRIPT",
		"OBJECT",
		"SCRIPT",
		"SELECT",
		"STYLE",
		"SVG",
		"TEMPLATE",
		"TEXTAREA",
		"VIDEO",
	]);
	const blocks = [];
	let skippedTables = 0;
	let visited = 0;
	let size = 0;
	let tables = 0;
	let selection = null;
	let titleElement = null;
	let authorElement = null;
	const line = (value) => value.replace(/\s+/gu, " ").trim();

	function visible(element) {
		if (
			element.namespaceURI !== "http://www.w3.org/1999/xhtml" ||
			ignored.has(element.tagName) ||
			element.hidden ||
			element.getAttribute("aria-hidden") === "true" ||
			element.getAttribute("role") === "navigation"
		)
			return false;
		const closedDetails = element.parentElement?.closest("details:not([open])");
		if (closedDetails && !closedDetails.querySelector(":scope > summary")?.contains(element)) {
			return false;
		}
		const style = getComputedStyle(element);
		return (
			style.display !== "none" &&
			style.visibility === "visible" &&
			style.opacity !== "0" &&
			style.contentVisibility !== "hidden"
		);
	}

	function visibleTree(element) {
		for (let current = element; current; current = current.parentElement) {
			if (!visible(current)) return false;
		}
		return true;
	}

	function checkNode(node) {
		if (++visited > 50_000)
			throw new Error("The page is too large. Select a smaller article region.");
		return !selection || selection.intersectsNode(node);
	}

	function textValue(node, followingLink) {
		let value = node.data;
		if (selection) {
			const start = selection.startContainer === node ? selection.startOffset : 0;
			const end = selection.endContainer === node ? selection.endOffset : value.length;
			value = value.slice(start, end);
		}
		return { text: value, linked: followingLink ? line(value).length : 0 };
	}

	function collect(node, followingLink = false) {
		if (!checkNode(node)) return { text: "", linked: 0 };
		if (node.nodeType === Node.TEXT_NODE) return textValue(node, followingLink);
		if (node.nodeType !== Node.ELEMENT_NODE || !visible(node)) {
			return { text: "", linked: 0 };
		}
		if (node.tagName === "BR") return { text: " ", linked: 0 };
		let text = "";
		let linked = 0;
		for (const child of node.childNodes) {
			const part = collect(child, followingLink || node.tagName === "A");
			if (child.nodeType === Node.ELEMENT_NODE && /^(DIV|P|LI|H[1-6])$/.test(child.tagName)) {
				text += ` ${part.text} `;
			} else {
				text += part.text;
			}
			linked += part.linked;
		}
		return { text, linked: node.tagName === "A" ? line(text).length : linked };
	}

	function append(block, lengths, linked = 0) {
		const blockSize = lengths.reduce((sum, value) => sum + value.length, 0);
		const id = `capture-${blocks.length + 1}`;
		const linkedChars = linked ? String(Math.min(linked, blockSize)) : "";
		size += blockSize + id.length + block.type.length + linkedChars.length;
		if (blockSize > 8000 || size > 200_000 || blocks.length >= 1000) {
			throw new Error("The capture exceeds article limits. Select a smaller region.");
		}
		blocks.push({ id, ...block, ...(linkedChars ? { linked_chars: linkedChars } : {}) });
	}

	function prose(type, part) {
		const text = line(part.text);
		if (text) append({ type, text }, [text], part.linked);
	}

	function captureList(list) {
		const items = [];
		let linked = 0;
		function listItems(element) {
			const entries = [...element.children].filter(
				(child) => child.tagName === "LI" && visible(child),
			);
			let number = element.hasAttribute("start")
				? element.start
				: element.reversed
					? entries.length
					: 1;
			for (const entry of entries) {
				const ordered = element.tagName === "OL";
				if (ordered && entry.hasAttribute("value")) number = entry.value;
				let pending = "";
				let prefix = ordered ? `${number}. ` : "";
				function addItem() {
					const text = line(pending);
					if (text) {
						items.push(prefix + text);
						prefix = "";
					}
					pending = "";
				}
				function visitListChild(child, followingLink = false) {
					if (!checkNode(child)) return;
					if (child.nodeType === Node.TEXT_NODE) {
						const part = textValue(child, followingLink);
						pending += part.text;
						linked += part.linked;
						return;
					}
					if (child.nodeType !== Node.ELEMENT_NODE || !visible(child)) return;
					if (child.tagName === "OL" || child.tagName === "UL") {
						addItem();
						listItems(child);
						return;
					}
					const separate = /^(BR|DIV|P|FIGURE|BLOCKQUOTE)$/.test(child.tagName);
					if (separate) pending += " ";
					for (const grandchild of child.childNodes) {
						visitListChild(grandchild, followingLink || child.tagName === "A");
					}
					if (separate) pending += " ";
				}
				for (const child of entry.childNodes) visitListChild(child);
				addItem();
				number += element.reversed ? -1 : 1;
			}
		}
		listItems(list);
		if (items.length > 100)
			throw new Error("A list exceeds 100 items. Capture a smaller region or paste it as text.");
		if (items.length) append({ type: "list", items }, items, linked);
	}

	function captureTable(table) {
		const caption = table.caption;
		const rows = [...table.rows].filter((row) => visibleTree(row));
		const complete =
			!selection ||
			(selection.comparePoint(table, 0) === 0 &&
				selection.comparePoint(table, table.childNodes.length) === 0);
		const grid = rows.map((row) => [...row.cells].filter(visible));
		const columns = grid[0];
		if (
			!complete ||
			!columns?.length ||
			grid.length < 2 ||
			columns.some(
				(cell) => cell.tagName !== "TH" && cell.getAttribute("role") !== "columnheader",
			) ||
			grid.some(
				(row) =>
					row.length !== columns.length ||
					row.some(
						(cell) => cell.colSpan !== 1 || cell.rowSpan !== 1 || cell.querySelector("table"),
					),
			)
		) {
			skippedTables += 1;
			if (caption) prose("caption", collect(caption));
			return;
		}
		if (++tables > 10 || grid.length > 101 || columns.length > 12) {
			throw new Error(
				"A capture can include 10 tables, each with up to 12 columns and 100 data rows.",
			);
		}
		const [headers, ...cells] = grid.map((row) => row.map((cell) => line(collect(cell).text)));
		if (
			headers.some((cell) => !cell || cell.length > 80) ||
			cells.some((row) => row.some((cell) => cell.length > 512))
		) {
			throw new Error(
				"Table headers must have 1–80 characters and each data cell can have up to 512.",
			);
		}
		const captionFirst =
			caption &&
			Boolean(caption.compareDocumentPosition(rows[0]) & Node.DOCUMENT_POSITION_FOLLOWING);
		if (captionFirst) prose("caption", collect(caption));
		append({ type: "table", columns: headers, rows: cells }, [...headers, ...cells.flat()]);
		if (caption && !captionFirst) prose("caption", collect(caption));
	}

	let pending = { text: "", linked: 0 };
	function flush() {
		prose("paragraph", pending);
		pending = { text: "", linked: 0 };
	}

	function walk(node, followingLink = false) {
		if (!checkNode(node)) return;
		if (node.nodeType === Node.TEXT_NODE) {
			const part = textValue(node, followingLink);
			pending.text += part.text;
			pending.linked += part.linked;
			return;
		}
		if (node.nodeType !== Node.ELEMENT_NODE || !visible(node)) return;
		if (node === titleElement || node === authorElement) return;
		const tag = node.tagName;
		if (tag === "BR" || tag === "HR") {
			flush();
			return;
		}
		if (/^(H[1-6]|P|FIGCAPTION)$/.test(tag)) {
			flush();
			prose(
				tag === "P" ? "paragraph" : tag === "FIGCAPTION" ? "caption" : "heading",
				collect(node, followingLink),
			);
			return;
		}
		if (tag === "TABLE" || tag === "UL" || tag === "OL") {
			flush();
			if (tag === "TABLE") captureTable(node);
			else captureList(node);
			return;
		}
		const separate = /^(ARTICLE|SECTION|DIV|FIGURE|HEADER|MAIN|BLOCKQUOTE|PRE|DD|DT)$/.test(tag);
		if (separate) flush();
		for (const child of node.childNodes) walk(child, followingLink || tag === "A");
		if (separate) flush();
	}

	try {
		const attribution = new URL(location.href);
		if (!/^https?:$/.test(attribution.protocol))
			throw new Error("Open an HTTP or HTTPS article page first.");
		attribution.username = "";
		attribution.password = "";
		attribution.search = "";
		attribution.hash = "";
		const selected = document.getSelection();
		let root;
		if (selected?.rangeCount === 1 && !selected.isCollapsed && selected.toString().trim()) {
			selection = selected.getRangeAt(0);
			const common = selection.commonAncestorContainer;
			root = common.nodeType === Node.ELEMENT_NODE ? common : common.parentElement;
			const containingTable = root?.closest("table");
			if (containingTable) root = containingTable;
		} else {
			const selector = "article, [role=article]";
			const articles = [...document.querySelectorAll(selector)].filter(
				(element) => visibleTree(element) && !element.parentElement?.closest(selector),
			);
			const mains = [...document.querySelectorAll("main, [role=main]")].filter(visibleTree);
			root =
				articles.length === 1
					? articles[0]
					: articles.length === 0 && mains.length === 1
						? mains[0]
						: null;
		}
		if (!root || !visibleTree(root))
			throw new Error(
				"Select the visible article text and run capture again, or paste plain text.",
			);
		if (!selection) {
			titleElement = [...root.querySelectorAll("h1")].find(visibleTree);
			authorElement = [...root.querySelectorAll("[rel=author], [itemprop=author], .byline")].find(
				visibleTree,
			);
		}
		const title = line((titleElement && collect(titleElement).text) || document.title);
		const author = authorElement ? line(collect(authorElement).text) : "";
		const source_url = attribution.href;
		const captured_at = new Date().toISOString();
		const language = /^(zh|cmn)(?:-|$)/i.test(root.closest("[lang]")?.lang ?? "") ? "zh" : "en";
		if (!title || title.length > 300 || author.length > 200 || source_url.length > 2048) {
			throw new Error(
				"Capture metadata exceeds article limits. Paste the text manually to supply your own title and URL.",
			);
		}
		size = title.length + author.length + source_url.length + captured_at.length + language.length;
		walk(root);
		flush();
		if (!blocks.length)
			throw new Error("No readable article text was found. Select the text or paste it manually.");
		const payload =
			marker +
			JSON.stringify({
				title,
				...(author ? { author } : {}),
				source_url,
				captured_at,
				language,
				blocks,
			});
		if (new TextEncoder().encode(payload).length > 1024 * 1024) {
			throw new Error("The capture exceeds 1 MiB. Select a smaller region.");
		}
		return { payload, skippedTables };
	} catch (error) {
		return { error: error instanceof Error ? error.message : "Could not capture this page." };
	}
})();
