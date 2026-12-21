import { FileText, Globe, Lock } from "lucide-react-native";
import { type CSSProperties, type FormEvent, useState } from "react";
import { discoveryColors } from "../constants/discovery";
import { useTheme } from "../hooks/useTheme";
import type { OwnerUpload, UserUpload } from "../types";

export type ImportMetadata = Pick<
	UserUpload,
	"title" | "author" | "language" | "visibility"
> & Pick<OwnerUpload, "format">;
const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;

export function ImportDocument({
	save,
	busy,
	error,
}: {
	save: (metadata: ImportMetadata, bytes: Blob) => Promise<void>;
	busy: boolean;
	error: string;
}) {
	const { colors, theme } = useTheme();
	const palette = discoveryColors(theme, colors);
	const [mode, setMode] = useState<"file" | "paste">("file");
	const [file, setFile] = useState<File | null>(null);
	const [text, setText] = useState("");
	const [title, setTitle] = useState("");
	const [manuallyNamed, setManuallyNamed] = useState(false);
	const [author, setAuthor] = useState("");
	const [language, setLanguage] = useState<ImportMetadata["language"]>("en");
	const [visibility, setVisibility] = useState<ImportMetadata["visibility"]>("private");
	const [agreed, setAgreed] = useState(false);
	const [validation, setValidation] = useState("");
	const agreement =
		visibility === "private"
			? "I have permission to process this document for private use."
			: "I have distribution rights and agree to publish the finished EPUB and audiobook publicly.";

	const chooseMode = (next: typeof mode) => {
		if (mode === next) return;
		setMode(next);
		setFile(null);
		setText("");
		if (!manuallyNamed) setTitle("");
		setAgreed(false);
		setValidation("");
	};

	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (busy || !agreed) return;
		if (!title.trim() || !author.trim()) {
			setValidation("Enter a book title and author.");
			return;
		}
		if (mode === "file" && !file) {
			setValidation("Choose a PDF, DOCX or TXT file.");
			return;
		}
		const format = file ? file.name.toLowerCase().split(".").pop() : "txt";
		if (format !== "pdf" && format !== "docx" && format !== "txt") {
			setValidation("Choose a PDF, DOCX or TXT file.");
			return;
		}
		const bytes = file ?? new Blob([text], { type: "text/plain;charset=utf-8" });
		if (!bytes.size || (!file && !text.trim()) || bytes.size > MAX_DOCUMENT_BYTES) {
			setValidation("Provide nonempty text or a file no larger than 16 MiB.");
			return;
		}
		setValidation("");
		void save({ title: title.trim(), author: author.trim(), language, format, visibility }, bytes);
	};

	const inputStyle: CSSProperties = {
		font: "inherit",
		boxSizing: "border-box",
		width: "100%",
		padding: "10px 12px",
		minHeight: 44,
		border: `1px solid ${palette.border}`,
		borderRadius: 8,
		background: palette.background,
		color: palette.text,
	};
	const labelStyle: CSSProperties = { display: "grid", gap: 6, fontWeight: 600 };
	const rowStyle: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 8 };
	const switchStyle = (selected: boolean): CSSProperties => ({
		display: "inline-flex",
		alignItems: "center",
		gap: 8,
		minHeight: 44,
		padding: "0 12px",
		borderRadius: 8,
		border: `1px solid ${selected ? palette.primary : palette.border}`,
		background: palette.card,
		color: selected ? palette.primary : palette.text,
		font: "inherit",
		fontWeight: 600,
		cursor: "pointer",
	});
	const legendStyle: CSSProperties = { fontWeight: 600, marginBottom: 8, padding: 0 };
	const groupStyle: CSSProperties = { border: 0, margin: 0, padding: 0, minWidth: 0 };
	const description: CSSProperties = { margin: 0, color: palette.muted, lineHeight: 1.5 };
	return (
		<form onSubmit={submit} aria-label="Import document">
			<fieldset
				disabled={busy}
				style={{
					...groupStyle,
					display: "grid",
					gap: 18,
					color: palette.text,
					fontFamily: "system-ui, sans-serif",
				}}
			>
				<div style={rowStyle}>
					<button
						type="button"
						aria-pressed={mode === "file"}
						onClick={() => chooseMode("file")}
						style={switchStyle(mode === "file")}
					>
						Choose file
					</button>
					<button
						type="button"
						aria-pressed={mode === "paste"}
						onClick={() => chooseMode("paste")}
						style={switchStyle(mode === "paste")}
					>
						Paste text
					</button>
				</div>
				<p style={description}>Text PDF, DOCX or UTF-8 TXT up to 16 MiB.</p>
				<details style={description}>
					<summary style={{ cursor: "pointer" }}>Account limits</summary>
					<p>
						Save up to 10 imports per 24 hours and 256 MiB of originals in total. You can start
						narration 3 times per UTC day, including retries and resumed jobs.
					</p>
				</details>
				{mode === "file" ? (
					<div style={{ display: "grid", gap: 8 }}>
						<label style={labelStyle}>
							Document file
							<input
								type="file"
								accept=".pdf,.docx,.txt"
								style={inputStyle}
								onChange={(event) => {
									const selected = event.currentTarget.files?.[0] ?? null;
									setFile(selected);
									if (!manuallyNamed)
										setTitle(selected?.name.replace(/\.[^.]+$/, "").slice(0, 300) ?? "");
									setAgreed(false);
									setValidation("");
								}}
							/>
						</label>
						{file && (
							<div
								style={{
									...rowStyle,
									overflowWrap: "anywhere",
									alignItems: "center",
									color: palette.muted,
								}}
							>
								<FileText size={18} />
								{file.name} · {Math.ceil(file.size / 1024)} KB
							</div>
						)}
					</div>
				) : (
					<label style={labelStyle}>
						Paste document text
						<textarea
							rows={6}
							value={text}
							style={{ ...inputStyle, resize: "vertical" }}
							onChange={(event) => {
								setText(event.target.value);
								setAgreed(false);
							}}
						/>
					</label>
				)}
				<label style={labelStyle}>
					Book title
					<input
						type="text"
						maxLength={300}
						required
						value={title}
						style={inputStyle}
						onChange={(event) => {
							setTitle(event.target.value);
							setManuallyNamed(true);
						}}
					/>
				</label>
				<label style={labelStyle}>
					Author
					<input
						type="text"
						maxLength={200}
						required
						value={author}
						style={inputStyle}
						onChange={(event) => setAuthor(event.target.value)}
					/>
				</label>
				<fieldset style={groupStyle}>
					<legend style={legendStyle}>Narration language</legend>
					<div style={rowStyle}>
						<button
							type="button"
							aria-pressed={language === "en"}
							onClick={() => setLanguage("en")}
							style={switchStyle(language === "en")}
						>
							English
						</button>
						<button
							type="button"
							aria-pressed={language === "zh"}
							onClick={() => setLanguage("zh")}
							style={switchStyle(language === "zh")}
						>
							Mandarin
						</button>
					</div>
				</fieldset>
				<fieldset style={groupStyle}>
					<legend style={legendStyle}>Who can read and listen?</legend>
					<div style={rowStyle}>
						{(["private", "public"] as const).map((choice) => (
							<label key={choice} style={switchStyle(choice === visibility)}>
								<input
									type="radio"
									name="visibility"
									value={choice}
									checked={visibility === choice}
									onChange={() => {
										setVisibility(choice);
										setAgreed(false);
									}}
									style={{ accentColor: palette.primary }}
								/>
								{choice === "private" ? <Lock size={16} /> : <Globe size={16} />}
								{choice === "private" ? "Private" : "Public"}
							</label>
						))}
					</div>
					<p aria-live="polite" style={{ ...description, marginTop: 8 }}>
						{visibility === "private"
							? "Only your account can read, listen to, or download this book."
							: "Anyone can find and open the finished book. Downloaded copies can be kept and shared."}
					</p>
					<p style={{ ...description, marginTop: 6 }}>You can’t change visibility after import.</p>
				</fieldset>
				<p style={description}>
					OpenShelf’s processing PC reads your original file to create the book. The original stays
					private.
				</p>
				<label style={{ display: "flex", alignItems: "flex-start", gap: 8, lineHeight: 1.5 }}>
					<input
						type="checkbox"
						required
						checked={agreed}
						onChange={(event) => setAgreed(event.target.checked)}
						style={{ marginTop: 5, accentColor: palette.primary }}
					/>
					{agreement}
				</label>
				{(validation || error) && (
					<div role="alert" style={description}>
						{validation || error}
					</div>
				)}
				<div style={rowStyle}>
					<button
						type="submit"
						disabled={!agreed || busy}
						style={{
							...switchStyle(true),
							background: palette.primary,
							color: palette.primaryText,
							opacity: !agreed || busy ? 0.55 : 1,
						}}
					>
						{busy
							? "Saving document…"
							: visibility === "private"
								? "Create private book"
								: "Create & publish publicly"}
					</button>
				</div>
			</fieldset>
		</form>
	);
}
