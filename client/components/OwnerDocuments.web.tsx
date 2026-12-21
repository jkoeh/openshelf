import { Link } from "expo-router";
import { FileText, Globe, Lock } from "lucide-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { discoveryColors } from "../constants/discovery";
import { useOwner } from "../hooks/useOwner";
import { useTheme } from "../hooks/useTheme";
import {
	ApiError,
	cancelGenerationJob,
	createGenerationJob,
	epubUrl,
	fetchGenerationJob,
	fetchOwnerUploads,
	fetchUpload,
	fetchUserUploads,
	retryGenerationJob,
	uploadUserArticle,
	uploadUserDocument,
} from "../lib/api";
import type { ArticleCapture } from "../lib/article-capture";
import type { GenerationJob, OwnerUpload, UserUpload } from "../types";
import { ImportArticle } from "./ImportArticle.web";
import { ImportDocument, type ImportMetadata } from "./ImportDocument.web";
import type { DocumentsPanel } from "./OwnerDocuments";

const PAGE_SIZE = 30;
const POLL_MS = 5_000;

function generationText(job: GenerationJob | null) {
	switch (job?.state) {
		case "queued":
			return "Queued";
		case "running":
			switch (job.stage) {
				case "synthesis":
					return "Generating audio";
				case "alignment":
					return "Syncing audio and text";
				case "encode":
					return "Encoding audio";
				case "upload":
					return "Saving finished book";
				default:
					return "Preparing document";
			}
		case "completed":
			return "Ready";
		case "failed":
			return job.error_code === "INVALID_DOCUMENT" ? "Cannot extract text" : "Generation failed";
		case "canceled":
			return "Generation canceled";
		default:
			return "File saved";
	}
}

function userError(reason: unknown, fallback: string) {
	if (reason instanceof ApiError) {
		if (reason.code === "QUEUE_FULL")
			return "Your import is saved. The generation queue is full. Try queueing again when a slot opens.";
		return reason.message || fallback;
	}
	return fallback;
}

function LibraryAction({
	label,
	run,
	disabled,
}: { label: string; run: () => void; disabled?: boolean }) {
	const { colors, theme } = useTheme();
	const palette = discoveryColors(theme, colors);
	return (
		<Pressable
			accessibilityRole="button"
			onPress={run}
			disabled={disabled}
			style={{
				minHeight: 44,
				justifyContent: "center",
				borderWidth: 1,
				borderColor: palette.border,
				borderRadius: 8,
				paddingHorizontal: 12,
				opacity: disabled ? 0.5 : 1,
			}}
		>
			<Text style={{ color: palette.primary, fontSize: 14, fontWeight: "600" }}>{label}</Text>
		</Pressable>
	);
}

function UploadCard({
	upload,
	initialError,
	creating,
}: {
	upload: OwnerUpload | UserUpload;
	initialError?: string;
	creating?: boolean;
}) {
	const { session, adminSession, checking, invalidateSession } = useOwner();
	const { colors, theme } = useTheme();
	const palette = discoveryColors(theme, colors);
	const [job, setJob] = useState<GenerationJob | null>(null);
	const [readingReady, setReadingReady] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [statusError, setStatusError] = useState("");
	const busyRef = useRef(false);
	const modern = "visibility" in upload ? upload : null;
	const article = modern?.format === "article";
	const canStart = !article || !!adminSession;
	const readyToRead = readingReady || !!modern?.reading_ready;
	const id = job?.id ?? upload.job_id;
	const needsJob = !job || job.state === "queued" || job.state === "running";
	const needsReading = !!modern && !readyToRead && (needsJob || job?.state === "completed");
	const uploadId = upload.id;

	useEffect(() => {
		if (!id || checking || busy || (!needsJob && !needsReading)) return;
		const controller = new AbortController();
		const signal = controller.signal;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const refresh = async () => {
			try {
				// A slow audio-status request must never hide a ready EPUB.
				if (needsReading) {
					const reading = await fetchUpload(uploadId, signal);
					if (signal.aborted || busyRef.current) return;
					if (reading.reading_ready) {
						setReadingReady(true);
						return;
					}
				}
				const current = needsJob ? await fetchGenerationJob(id, signal) : null;
				if (signal.aborted || busyRef.current) return;
				if (current) setJob(current);
				setStatusError("");
			} catch (reason) {
				if (signal.aborted || busyRef.current) return;
				if (reason instanceof ApiError && reason.status === 401) invalidateSession();
				setStatusError("Could not refresh generation status. Retrying shortly.");
			} finally {
				if (!signal.aborted) timer = setTimeout(refresh, POLL_MS);
			}
		};
		void refresh();
		return () => {
			controller.abort();
			clearTimeout(timer);
		};
	}, [id, busy, checking, needsJob, needsReading, uploadId, invalidateSession]);

	const apply = async (action: "create" | "cancel" | "retry") => {
		if (!session || busyRef.current || checking || (action !== "cancel" && !canStart)) return;
		busyRef.current = true;
		setBusy(true);
		setError("");
		try {
			const next =
				action === "cancel" && id
					? await cancelGenerationJob(id, session)
					: action === "retry" && id
						? await retryGenerationJob(id, session)
						: await createGenerationJob(upload.source_id, session);
			setJob(next);
			setStatusError("");
		} catch (reason) {
			if (reason instanceof ApiError && reason.status === 401) invalidateSession();
			setError(userError(reason, "Could not update generation. Try again."));
		} finally {
			busyRef.current = false;
			setBusy(false);
		}
	};

	const available = !!(upload.author_slug && upload.title_slug) || job?.state === "completed";
	const authorSlug = modern ? "user-book" : (job?.author_slug ?? upload.author_slug);
	const titleSlug = modern ? upload.id : (job?.title_slug ?? upload.title_slug);
	const openBook = available && authorSlug && titleSlug;
	const active = job?.state === "queued" || job?.state === "running";
	const stopped = job?.state === "failed" || job?.state === "canceled";
	const invalid = job?.error_code === "INVALID_DOCUMENT";
	const linkStyle = {
		color: palette.primary,
		fontSize: 14,
		lineHeight: 44,
		fontWeight: "600",
	} as const;
	const AccessIcon = modern?.visibility === "private" ? Lock : modern ? Globe : FileText;
	const message = error ?? initialError;
	return (
		<View
			testID={`user-upload-${upload.id}`}
			style={{
				borderColor: palette.border,
				borderWidth: 1,
				borderRadius: 12,
				padding: 16,
				gap: 8,
				backgroundColor: palette.card,
			}}
		>
			<View style={{ flexDirection: "row", alignItems: "flex-start", gap: 12 }}>
				<View style={{ backgroundColor: palette.background, padding: 10, borderRadius: 8 }}>
					<AccessIcon size={20} color={palette.primary} />
				</View>
				<View style={{ flex: 1, gap: 4 }}>
					<Text
						accessibilityRole="header"
						style={{ color: palette.text, fontSize: 19, fontFamily: "Georgia", fontWeight: "700" }}
					>
						{upload.title}
					</Text>
					<Text style={{ color: palette.muted }}>{upload.author}</Text>
					<Text style={{ color: palette.muted }}>
						{modern?.visibility === "private" ? "Private" : "Public"} ·{" "}
						{upload.language === "zh" ? "Mandarin" : "English"}
						{article && " · Article"}
					</Text>
				</View>
			</View>
			<Text accessibilityLiveRegion="polite" style={{ color: palette.text, fontWeight: "600" }}>
				{creating
					? "Requesting generation…"
					: job
						? generationText(job)
						: available
							? "Ready"
							: id
								? "Checking progress…"
								: "File saved"}
			</Text>
			{job?.state === "queued" && (
				<Text style={{ color: palette.muted }}>Waiting for the processing PC.</Text>
			)}
			{invalid && (
				<Text style={{ color: palette.muted }}>
					{article
						? "Review the article text and its tables, then import a corrected capture."
						: "Use a PDF with selectable text, an unencrypted DOCX or UTF-8 TXT. Run OCR on a scanned PDF before importing it again."}
				</Text>
			)}
			{stopped && job.can_retry === false && (
				<Text style={{ color: palette.muted }}>This job has no attempts remaining.</Text>
			)}
			{!id && !!message && (
				<Text accessibilityRole="alert" style={{ color: palette.text }}>
					{message}
				</Text>
			)}
			{id && !!error && (
				<Text accessibilityRole="alert" style={{ color: palette.text }}>
					{error}
				</Text>
			)}
			{!!statusError && (
				<Text accessibilityLiveRegion="polite" style={{ color: palette.muted }}>
					{statusError}
				</Text>
			)}
			<View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 14 }}>
				{modern && (readyToRead || available) && (
					<Link
						href={
							available && !article
								? `/read/user-book/${upload.id}`
								: { pathname: "/source/[id]", params: { id: upload.id, upload: "1" } }
						}
						style={linkStyle}
					>
						Read now
					</Link>
				)}
				{openBook && (
					<Link href={`/book/${authorSlug}/${titleSlug}`} style={linkStyle}>
						Start listening
					</Link>
				)}
				{modern && openBook && (
					<a
						href={epubUrl("user-book", upload.id)}
						download
						style={{ ...linkStyle, textDecoration: "none" }}
					>
						Download EPUB
					</a>
				)}
				{!id && !available && !creating && canStart && (
					<LibraryAction
						label={message ? "Try queueing again" : "Queue generation"}
						run={() => void apply("create")}
						disabled={busy}
					/>
				)}
				{active && (
					<LibraryAction
						label="Cancel generation"
						run={() => void apply("cancel")}
						disabled={busy}
					/>
				)}
				{stopped && job.can_retry !== false && !invalid && canStart && (
					<LibraryAction label="Retry generation" run={() => void apply("retry")} disabled={busy} />
				)}
			</View>
		</View>
	);
}

function LegacyUploads() {
	const { invalidateSession, checking } = useOwner();
	const { colors, theme } = useTheme();
	const palette = discoveryColors(theme, colors);
	const [open, setOpen] = useState(false);
	const [rows, setRows] = useState<OwnerUpload[] | null>(null);
	const [error, setError] = useState("");
	const [attempt, setAttempt] = useState(0);

	// biome-ignore lint/correctness/useExhaustiveDependencies: A retry starts a fresh list request.
	useEffect(() => {
		if (!open || checking) return;
		const controller = new AbortController();
		setError("");
		void fetchOwnerUploads(controller.signal)
			.then(({ uploads }) => {
				if (!controller.signal.aborted) setRows(uploads);
			})
			.catch((reason: unknown) => {
				if (controller.signal.aborted) return;
				if (reason instanceof ApiError && reason.status === 401) invalidateSession();
				setError(userError(reason, "Could not load legacy owner uploads."));
			});
		return () => controller.abort();
	}, [attempt, checking, invalidateSession, open]);

	return (
		<View style={{ alignItems: "flex-start", gap: 10 }}>
			<LibraryAction
				label={open ? "Close legacy owner uploads" : "Legacy owner uploads"}
				run={() => setOpen((current) => !current)}
			/>
			{open && (
				<View style={{ width: "100%", gap: 10 }}>
					{!rows && !error && (
						<ActivityIndicator
							accessibilityLabel="Loading legacy owner uploads"
							color={palette.primary}
						/>
					)}
					{rows?.length === 0 && <Text style={{ color: palette.muted }}>No legacy uploads.</Text>}
					{!!error && (
						<>
							<Text accessibilityRole="alert" style={{ color: palette.text }}>
								{error}
							</Text>
							<LibraryAction
								label="Retry legacy imports"
								run={() => setAttempt((count) => count + 1)}
							/>
						</>
					)}
					{rows?.map((row) => (
						<UploadCard key={row.id} upload={row} />
					))}
				</View>
			)}
		</View>
	);
}

export default function OwnerDocuments({
	mode,
	onChangePanel,
}: {
	mode: DocumentsPanel;
	onChangePanel: (panel: DocumentsPanel) => void;
}) {
	const { session, adminSession, user, checking, invalidateSession } = useOwner();
	const { colors, theme } = useTheme();
	const palette = discoveryColors(theme, colors);
	const [uploads, setUploads] = useState<UserUpload[]>([]);
	const [nextOffset, setNextOffset] = useState<number | null>(null);
	const [loading, setLoading] = useState(false);
	const [saving, setSaving] = useState(false);
	const [queueing, setQueueing] = useState<string | null>(null);
	const [listError, setListError] = useState("");
	const [saveError, setSaveError] = useState("");
	const [queueErrors, setQueueErrors] = useState<Record<string, string>>({});
	const active = useRef(false);
	const savingRef = useRef(false);
	const pendingList = useRef<AbortController | null>(null);
	const pendingArticle = useRef<AbortController | null>(null);

	useEffect(() => {
		active.current = true;
		return () => {
			active.current = false;
			pendingArticle.current?.abort();
		};
	}, []);

	const load = useCallback(
		async (offset: number) => {
			pendingList.current?.abort();
			const controller = new AbortController();
			pendingList.current = controller;
			setLoading(true);
			setListError("");
			try {
				const page = await fetchUserUploads(offset, PAGE_SIZE, controller.signal);
				if (controller.signal.aborted) return;
				setUploads((current) => {
					const known = new Map(current.map((row) => [row.id, row]));
					const rows = page.uploads.map((row) => ({
						...row,
						job_id: row.job_id ?? known.get(row.id)?.job_id,
					}));
					return offset
						? [...current.filter((row) => !rows.some((next) => next.id === row.id)), ...rows]
						: rows;
				});
				setNextOffset(page.next_offset);
			} catch (reason) {
				if (controller.signal.aborted) return;
				if (reason instanceof ApiError && reason.status === 401) invalidateSession();
				setListError(userError(reason, "Could not load My books. Try again."));
			} finally {
				if (!controller.signal.aborted) setLoading(false);
			}
		},
		[invalidateSession],
	);

	useEffect(() => {
		if (mode !== "library" || checking) return;
		void load(0);
		return () => pendingList.current?.abort();
	}, [checking, load, mode]);

	const saveImport = async (
		saveBytes: () => Promise<UserUpload>,
		noun: "article" | "document",
	) => {
		if (!session || savingRef.current || checking) return;
		savingRef.current = true;
		setSaving(true);
		setSaveError("");
		try {
			const upload = await saveBytes();
			if (!active.current) return;
			setUploads((current) => [upload, ...current.filter((row) => row.id !== upload.id)]);
			setQueueing(upload.id);
			onChangePanel("library");
			try {
				const job = await createGenerationJob(upload.source_id, session);
				if (active.current)
					setUploads((current) =>
						current.map((row) => (row.id === upload.id ? { ...row, job_id: job.id } : row)),
					);
			} catch (reason) {
				if (!active.current) return;
				if (reason instanceof ApiError && reason.status === 401) invalidateSession();
				setQueueErrors((current) => ({
					...current,
					[upload.id]: userError(reason, `Your ${noun} is saved. Try queueing generation again.`),
				}));
			} finally {
				if (active.current) setQueueing(null);
			}
		} catch (reason) {
			if (!active.current) return;
			if (reason instanceof ApiError && reason.status === 401) invalidateSession();
			setSaveError(userError(reason, `Could not save the ${noun}. Try again.`));
		} finally {
			savingRef.current = false;
			if (active.current) setSaving(false);
		}
	};

	const saveDocument = async (metadata: ImportMetadata, bytes: Blob) => {
		if (session) await saveImport(() => uploadUserDocument(session, metadata, bytes), "document");
	};

	const saveArticle = async (article: ArticleCapture) => {
		if (!adminSession || savingRef.current || checking) return;
		const controller = new AbortController();
		pendingArticle.current = controller;
		await saveImport(() => uploadUserArticle(adminSession, article, controller.signal), "article");
		if (pendingArticle.current === controller) pendingArticle.current = null;
	};

	return (
		<View
			style={{
				display: checking ? "none" : "flex",
				padding: 18,
				maxWidth: 700,
				gap: 16,
				backgroundColor: palette.card,
				borderWidth: 1,
				borderColor: palette.border,
				borderRadius: 16,
				marginTop: 18,
			}}
		>
			<Text
				accessibilityRole="header"
				style={{ color: palette.text, fontFamily: "Georgia", fontSize: 28, fontWeight: "700" }}
			>
				{mode === "import" ? "Import document" : mode === "article" ? "Import article" : "My books"}
			</Text>
			{mode === "import" ? (
				<ImportDocument save={saveDocument} busy={saving} error={saveError} />
			) : mode === "article" && adminSession ? (
				<ImportArticle save={saveArticle} busy={saving} error={saveError} />
			) : (
				<>
					{adminSession && (
						<View style={{ alignItems: "flex-start" }}>
							<LibraryAction label="Import article" run={() => {
								setSaveError("");
								onChangePanel("article");
							}} />
						</View>
					)}
					{loading && (
						<ActivityIndicator accessibilityLabel="Loading My books" color={palette.primary} />
					)}
					{!!listError && (
						<>
							<Text accessibilityRole="alert" style={{ color: palette.text }}>
								{listError}
							</Text>
							<LibraryAction label="Refresh My books" run={() => void load(0)} />
						</>
					)}
					{uploads.length === 0 && !loading && !listError && (
						<Text style={{ color: palette.muted }}>Import a document to start your library.</Text>
					)}
					{uploads.map((upload) => (
						<UploadCard
							key={upload.id}
							upload={upload}
							creating={queueing === upload.id}
							initialError={queueErrors[upload.id]}
						/>
					))}
					{nextOffset !== null && (
						<LibraryAction
							label="More books"
							disabled={loading}
							run={() => void load(nextOffset)}
						/>
					)}
					{user?.admin && <LegacyUploads />}
				</>
			)}
		</View>
	);
}
