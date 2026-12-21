import { Lock } from "lucide-react-native";
import { type CSSProperties, type FormEvent, useEffect, useState } from "react";
import { discoveryColors } from "../constants/discovery";
import { useTheme } from "../hooks/useTheme";
import {
	type ArticleBlock,
	type ArticleCapture,
	type ProseKind,
	articleUrl,
	parseArticlePaste,
	singleLine,
	splitArticleTable,
	validateArticle,
} from "../lib/article-capture";
import {
	bookmarkletUrl,
	downloadCaptureExtension,
	loadCaptureScript,
} from "../lib/article-capture-tools.web";

const field: CSSProperties = { display: "grid", gap: 6, minWidth: 0, fontWeight: 600 };
const actions: CSSProperties = { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 };
const stack: CSSProperties = { display: "grid", gap: 14, minWidth: 0 };
const group: CSSProperties = { border: 0, padding: 0, margin: 0, minWidth: 0 };
const kindLabel = {
	heading: "Heading",
	paragraph: "Paragraph",
	caption: "Caption",
	list: "List",
	table: "Table",
} as const;

function CaptureTools({ button, muted }: { button: CSSProperties; muted: CSSProperties }) {
	const [script, setScript] = useState("");
	const [error, setError] = useState("");
	const [status, setStatus] = useState("");
	const [busy, setBusy] = useState(false);
	const [open, setOpen] = useState(false);

	useEffect(() => {
		if (!open || script) return;
		let active = true;
		setError("");
		void loadCaptureScript()
			.then((source) => {
				if (active) setScript(source);
			})
			.catch(() => {
				if (active) setError("Could not load the capture tools. You can paste the article text.");
			});
		return () => {
			active = false;
		};
	}, [open, script]);

	const bookmarklet = script ? bookmarkletUrl(script) : "";
	const run = async (action: "copy" | "download") => {
		setBusy(true);
		setError("");
		setStatus("");
		try {
			if (action === "copy") {
				await navigator.clipboard.writeText(bookmarklet);
				setStatus("Bookmark URL copied. Paste it into the URL field of a new bookmark.");
			} else {
				await downloadCaptureExtension(script);
			}
		} catch {
			setError(
				action === "copy"
					? "Clipboard access was blocked. Drag the capture link to your bookmarks bar."
					: "Could not download the capture extension. Try again.",
			);
		} finally {
			setBusy(false);
		}
	};

	return (
		<details onToggle={(event) => setOpen(event.currentTarget.open)} style={muted}>
			<summary>Capture tools</summary>
			<p>
				Drag the capture link to your bookmarks bar, then use it on an open article. If the page has
				several articles, select the text before running capture. The capture goes to your
				clipboard, where other apps or devices may be able to read it.
			</p>
			{!script && !error && <output>Loading capture tools…</output>}
			{script && (
				<>
					<div style={actions}>
						<a
							ref={(link) => {
								link?.setAttribute("href", bookmarklet);
							}}
							draggable
							// biome-ignore lint/a11y/useValidAnchor: The link is for dragging to the bookmarks bar.
							onClick={(event) => event.preventDefault()}
							style={{ ...button, display: "inline-flex", alignItems: "center" }}
						>
							Capture for OpenShelf
						</a>
						<button type="button" onClick={() => void run("copy")} disabled={busy} style={button}>
							Copy bookmark URL
						</button>
					</div>
					<p>
						If the bookmarklet is blocked, paste visible text manually or download the Chrome or
						Edge extension. Unzip it, enable developer mode on the browser's Extensions page, and
						choose Load unpacked. Select the unzipped folder.
					</p>
					<button type="button" onClick={() => void run("download")} disabled={busy} style={button}>
						Download capture extension
					</button>
				</>
			)}
			{status && <output style={{ display: "block" }}>{status}</output>}
			{error && <p role="alert">{error}</p>}
		</details>
	);
}

function BlockEditor({
	block,
	index,
	count,
	input,
	button,
	change,
	remove,
	move,
}: {
	block: ArticleBlock;
	index: number;
	count: number;
	input: CSSProperties;
	button: CSSProperties;
	change: (block: ArticleBlock) => void;
	remove: () => void;
	move: (offset: number) => void;
}) {
	const label = `Block ${index + 1}`;
	return (
		<fieldset style={{ ...group, ...stack, borderTop: "1px solid currentColor", paddingTop: 8 }}>
			<legend>
				{label} · {kindLabel[block.type]}
			</legend>
			{block.type === "table" ? (
				<section
					aria-label={`${label} table editor`}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users can scroll the table.
					tabIndex={0}
					style={{ overflowX: "auto", maxWidth: "100%" }}
				>
					<table aria-label={`${label} table`} style={{ borderSpacing: 4 }}>
						<thead>
							<tr>
								{block.columns.map((column, i) => (
									// biome-ignore lint/suspicious/noArrayIndexKey: Table column identity is its position.
									<th key={i} scope="col">
										<input
											aria-label={`${label} column ${i + 1} header`}
											value={column}
											style={{ ...input, minWidth: 124 }}
											onChange={(event) => {
												const columns = block.columns.slice();
												columns[i] = event.target.value;
												change({ ...block, columns });
											}}
										/>
									</th>
								))}
							</tr>
						</thead>
						<tbody>
							{block.rows.map((row, i) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: Table row identity is its position.
								<tr key={i}>
									{row.map((cell, j) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: Table cell identity is its position.
										<td key={j}>
											<input
												aria-label={`${label} row ${i + 1}, column ${j + 1}`}
												value={cell}
												style={input}
												onChange={(event) => {
													const rowValues = row.slice();
													rowValues[j] = event.target.value;
													const rows = block.rows.slice();
													rows[i] = rowValues;
													change({ ...block, rows });
												}}
											/>
										</td>
									))}
								</tr>
							))}
						</tbody>
					</table>
				</section>
			) : block.type === "list" ? (
				<label style={field}>
					{label} list items, one per line
					<textarea
						style={input}
						rows={4}
						value={block.items.join("\n")}
						onChange={(event) =>
							change({ id: block.id, type: "list", items: event.target.value.split("\n") })
						}
					/>
				</label>
			) : (
				<>
					<label style={field}>
						{label} type
						<select
							style={input}
							value={block.type}
							onChange={(event) =>
								change({ id: block.id, type: event.target.value as ProseKind, text: block.text })
							}
						>
							<option value="paragraph">Paragraph</option>
							<option value="heading">Heading</option>
							<option value="caption">Caption</option>
						</select>
					</label>
					<label style={field}>
						{label} text
						<textarea
							style={input}
							rows={3}
							value={block.text}
							onChange={(event) =>
								change({ id: block.id, type: block.type, text: event.target.value })
							}
						/>
					</label>
				</>
			)}
			<div style={actions}>
				<button
					type="button"
					aria-label={`Move ${label.toLowerCase()} up`}
					disabled={index === 0}
					onClick={() => move(-1)}
					style={button}
				>
					Move up
				</button>
				<button
					type="button"
					aria-label={`Move ${label.toLowerCase()} down`}
					disabled={index === count - 1}
					onClick={() => move(1)}
					style={button}
				>
					Move down
				</button>
				<button
					type="button"
					aria-label={`Remove ${label.toLowerCase()}`}
					onClick={remove}
					style={button}
				>
					Remove
				</button>
			</div>
		</fieldset>
	);
}

export function ImportArticle({
	save,
	busy,
	error,
}: {
	save: (article: ArticleCapture) => Promise<void>;
	busy: boolean;
	error: string;
}) {
	const { theme, colors } = useTheme();
	const palette = discoveryColors(theme, colors);
	const [paste, setPaste] = useState("");
	const [draft, setDraft] = useState<ArticleCapture | null>(null);
	const [agreed, setAgreed] = useState(false);
	const [validation, setValidation] = useState("");
	const [tableText, setTableText] = useState("");
	const [separator, setSeparator] = useState<"\t" | "|">("\t");

	const input: CSSProperties = {
		boxSizing: "border-box",
		width: "100%",
		minHeight: 44,
		padding: "8px 10px",
		border: `1px solid ${palette.border}`,
		borderRadius: 8,
		color: palette.text,
		background: palette.background,
		font: "inherit",
	};
	const button: CSSProperties = {
		minHeight: 44,
		padding: "0 12px",
		border: `1px solid ${palette.border}`,
		borderRadius: 8,
		color: palette.primary,
		background: palette.card,
		font: "inherit",
		fontWeight: 600,
	};
	const primary = { ...button, background: palette.primary, color: palette.primaryText };
	const muted: CSSProperties = { color: palette.muted, lineHeight: 1.5 };

	const startReview = () => {
		try {
			setDraft(parseArticlePaste(paste));
			setPaste("");
			setAgreed(false);
			setValidation("");
		} catch (reason) {
			setValidation(reason instanceof Error ? reason.message : "Could not read the capture.");
		}
	};
	const update = (fields: Partial<ArticleCapture>) => {
		setDraft((current) => current && { ...current, ...fields });
		setAgreed(false);
		setValidation("");
	};
	const addTable = () => {
		if (!draft) return;
		try {
			const table = splitArticleTable(tableText, separator, `table-${crypto.randomUUID()}`);
			if (
				draft.blocks.length >= 1000 ||
				draft.blocks.filter((block) => block.type === "table").length >= 10
			) {
				throw new Error("Use at most 10 tables and 1,000 blocks per article.");
			}
			update({ blocks: [...draft.blocks, table] });
			setTableText("");
		} catch (reason) {
			setValidation(reason instanceof Error ? reason.message : "Could not read the table.");
		}
	};

	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (!draft) {
			startReview();
			return;
		}
		if (!agreed || busy || tableText.trim()) return;
		const { author, ...fields } = draft;
		const article: ArticleCapture = {
			...fields,
			title: singleLine(draft.title),
			source_url: draft.source_url.trim(),
			...(author?.trim() ? { author: singleLine(author) } : {}),
			blocks: draft.blocks.map((block) => {
				if (block.type === "table") return block;
				return block.type === "list"
					? { ...block, items: block.items.map(singleLine) }
					: { ...block, text: singleLine(block.text) };
			}),
		};
		try {
			validateArticle(article);
			setValidation("");
			void save(article);
		} catch (reason) {
			setValidation(reason instanceof Error ? reason.message : "Review the article and try again.");
		}
	};

	const url = draft && articleUrl(draft.source_url);
	return (
		<form onSubmit={submit} aria-label="Import article">
			<fieldset
				disabled={busy}
				style={{ ...group, ...stack, color: palette.text, fontFamily: "system-ui, sans-serif" }}
			>
				<div style={actions}>
					<Lock size={16} aria-hidden /> <strong>Private · Only you</strong>
				</div>
				{!draft ? (
					<>
						<CaptureTools button={button} muted={muted} />
						<label style={field}>
							Paste an OpenShelf capture or article text
							<textarea
								rows={7}
								value={paste}
								style={input}
								onChange={(event) => {
									setPaste(event.target.value);
									setValidation("");
								}}
							/>
						</label>
						<div style={muted}>Separate plain-text paragraphs with blank lines.</div>
						<div style={actions}>
							<button type="submit" style={primary}>
								Review capture
							</button>
						</div>
					</>
				) : (
					<>
						<div style={actions}>
							<strong>Review capture</strong>
							<button
								type="button"
								style={button}
								onClick={() => {
									setDraft(null);
									setTableText("");
									setAgreed(false);
									setValidation("");
								}}
							>
								Start over
							</button>
						</div>
						<label style={field}>
							Article title
							<input
								required
								value={draft.title}
								onChange={(event) => update({ title: event.target.value })}
								style={input}
							/>
						</label>
						<label style={field}>
							Byline (optional)
							<input
								value={draft.author ?? ""}
								onChange={(event) => update({ author: event.target.value })}
								style={input}
							/>
						</label>
						<label style={field}>
							Source URL
							<input
								type="url"
								required
								value={draft.source_url}
								onChange={(event) => update({ source_url: event.target.value })}
								style={input}
							/>
						</label>
						{url && (url.search || url.hash) && (
							<div style={actions}>
								<button
									type="button"
									style={button}
									onClick={() => {
										url.search = "";
										url.hash = "";
										update({ source_url: url.href });
									}}
								>
									Remove URL query and fragment
								</button>
							</div>
						)}
						<label style={field}>
							Narration language
							<select
								value={draft.language}
								onChange={(event) =>
									update({ language: event.target.value === "zh" ? "zh" : "en" })
								}
								style={input}
							>
								<option value="en">English</option>
								<option value="zh">Mandarin</option>
							</select>
						</label>
						<div style={muted}>
							Captured{" "}
							<time dateTime={draft.captured_at}>
								{draft.captured_at.replace("T", " ").replace(/\.\d+Z$/, " UTC")}
							</time>
						</div>
						{draft.blocks.map((block, index) => (
							<BlockEditor
								key={block.id}
								block={block}
								index={index}
								count={draft.blocks.length}
								input={input}
								button={button}
								change={(next) =>
									update({
										blocks: draft.blocks.map((entry) => (entry.id === next.id ? next : entry)),
									})
								}
								remove={() =>
									update({ blocks: draft.blocks.filter((entry) => entry.id !== block.id) })
								}
								move={(offset) => {
									const blocks = draft.blocks.slice();
									[blocks[index + offset], blocks[index]] = [blocks[index], blocks[index + offset]];
									update({ blocks });
								}}
							/>
						))}
						<details style={muted}>
							<summary>Add a table from text</summary>
							<p>
								Paste the header first. Put each row on its own line and use the same separator
								between cells.
							</p>
							<div style={stack}>
								<label style={field}>
									Cell separator
									<select
										style={input}
										value={separator}
										onChange={(event) => setSeparator(event.target.value === "|" ? "|" : "\t")}
									>
										<option value={"\t"}>Tab</option>
										<option value="|">Pipe (|)</option>
									</select>
								</label>
								<label style={field}>
									Table text
									<textarea
										style={input}
										rows={4}
										value={tableText}
										onChange={(event) => {
											setTableText(event.target.value);
											setValidation("");
										}}
									/>
								</label>
								<div style={actions}>
									<button type="button" onClick={addTable} style={button}>
										Add table
									</button>
								</div>
							</div>
						</details>
						{tableText.trim() && (
							<div style={muted}>Add the pasted table or clear its text before saving.</div>
						)}
						<div style={muted}>
							The processing PC reads this capture to prepare the EPUB and standard narration.
						</div>
						<label style={{ ...actions, alignItems: "flex-start", flexWrap: "nowrap" }}>
							<input
								type="checkbox"
								checked={agreed}
								onChange={(event) => setAgreed(event.target.checked)}
								required
							/>
							I have permission to process this article for personal use.
						</label>
						<div style={actions}>
							<button
								type="submit"
								disabled={!agreed || busy || !!tableText.trim()}
								style={primary}
							>
								{busy ? "Saving article…" : "Save privately and narrate"}
							</button>
						</div>
					</>
				)}
				{validation && <div role="alert">{validation}</div>}
				{!validation && error && <div role="alert">{error}</div>}
			</fieldset>
		</form>
	);
}
