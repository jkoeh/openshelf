import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import {
	AccessibilityInfo,
	ActivityIndicator,
	Animated,
	Pressable,
	Platform,
	ScrollView,
	Text,
	View,
} from "react-native";
import Header from "../../components/Header";
import SourceArticleTable from "../../components/SourceArticleTable";
import SourceDocument from "../../components/SourceDocument";
import { useTheme } from "../../hooks/useTheme";
import { useUploadedBookGate } from "../../hooks/useUploadedBookGate";
import {
	ApiError,
	createGenerationJob,
	fetchGenerationJob,
	fetchSourceEpub,
	fetchUpload,
	fetchUploadReading,
} from "../../lib/api";
import { audioCreation } from "../../lib/audio-creation";
import { parseSourceEpub, type SourceSection } from "../../lib/source-epub";
import type { GenerationJob, UserUpload } from "../../types";

const CHINESE_CHAPTER = /^第[一二三四五六七八九十百千〇零两兩\d]+[回章節节]/u;

export default function SourceReader() {
	const params = useLocalSearchParams<SourceReaderParams>();
	const uploaded = params.upload === "1";
	const { ready, accountId } = useUploadedBookGate(uploaded);
	if (!ready) return null;
	return (
		<SourceReaderView
			key={JSON.stringify([params.id, uploaded, uploaded ? accountId : null])}
			params={params}
			uploaded={uploaded}
			canOpenUpload={accountId !== null}
		/>
	);
}

type SourceReaderParams = {
	id: string;
	title?: string;
	author?: string;
	job?: string;
	state?: string;
	indexed?: string;
	language?: string;
	upload?: string;
};

function SourceReaderView({
	params,
	uploaded,
	canOpenUpload,
}: {
	params: SourceReaderParams;
	uploaded: boolean;
	canOpenUpload: boolean;
}) {
	const router = useRouter();
	const { colors } = useTheme();
	const [upload, setUpload] = useState<UserUpload | null>(null);
	const [accessDenied, setAccessDenied] = useState(uploaded && !canOpenUpload);
	const [sections, setSections] = useState<SourceSection[]>([]);
	const [section, setSection] = useState(0);
	const [job, setJob] = useState<GenerationJob | null>(null);
	const [audioError, setAudioError] = useState("");
	const [textError, setTextError] = useState("");
	const [attempt, setAttempt] = useState(0);
	const scroll = useRef<ScrollView>(null);
	const storyOffset = useRef(0);
	const bob = useRef(new Animated.Value(0)).current;
	const started = useRef<{
		id: string;
		promise: Promise<GenerationJob>;
	} | null>(null);
	const progress = audioCreation(job);
	const jobId = uploaded ? upload?.job_id : params.job;
	const uploadLoaded = upload !== null;
	const active =
		(!uploaded || Boolean(jobId)) &&
		!audioError &&
		(!job || job.state === "queued" || job.state === "running");

	useEffect(() => {
		let alive = true;
		let animation: Animated.CompositeAnimation | undefined;
		const update = (reduced: boolean) => {
			animation?.stop();
			bob.setValue(0);
			if (active && !reduced && alive) {
				animation = Animated.loop(
					Animated.sequence([
						Animated.timing(bob, {
							toValue: -5,
							duration: 700,
							useNativeDriver: true,
						}),
						Animated.timing(bob, {
							toValue: 0,
							duration: 700,
							useNativeDriver: true,
						}),
					]),
				);
				animation.start();
			}
		};
		AccessibilityInfo.isReduceMotionEnabled().then(update);
		const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", update);
		return () => {
			alive = false;
			animation?.stop();
			subscription.remove();
		};
	}, [active, bob]);

	useEffect(() => {
		if (accessDenied) return;
		const controller = new AbortController();
		setTextError("");
		setSections([]);
		const loadText = async () => {
			try {
				let language = params.language;
				let bytes: Uint8Array;
				if (uploaded) {
					const metadata = await fetchUpload(params.id, controller.signal);
					if (controller.signal.aborted) return;
					setUpload(metadata);
					language = metadata.language;
					if (!metadata.reading_ready) {
						setTextError("Book text is still being prepared.");
						return;
					}
					bytes = await fetchUploadReading(params.id, controller.signal);
				} else {
					bytes = await fetchSourceEpub(params.id, controller.signal);
				}
				if (controller.signal.aborted) return;
				setSections(parseSourceEpub(bytes, language));
				setSection(0);
			} catch (error) {
				if (controller.signal.aborted) return;
				if (uploaded && error instanceof ApiError && [401, 403, 404].includes(error.status)) {
					setUpload(null);
					setAccessDenied(true);
				} else {
					setTextError(error instanceof Error ? error.message : "Could not load the book.");
				}
			}
		};
		void loadText();
		return () => controller.abort();
	}, [accessDenied, params.id, params.language, attempt, uploaded]);

	useEffect(() => {
		if (accessDenied || (uploaded && !uploadLoaded)) return;
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let currentId = jobId;
		const follow = async (promise: Promise<GenerationJob>) => {
			try {
				const next = await promise;
				if (controller.signal.aborted) return;
				currentId = next.id;
				setJob(next);
				setAudioError("");
				if (next.state === "queued" || next.state === "running") {
					timer = setTimeout(() => follow(fetchGenerationJob(next.id, controller.signal)), 15_000);
				}
			} catch (error) {
				if (controller.signal.aborted) return;
				setAudioError(
					!uploaded && error instanceof Error
						? error.message
						: "Audio status is unavailable. You can keep reading.",
				);
				// Retry status reads without submitting a duplicate generation job.
				if (currentId) {
					const id = currentId;
					timer = setTimeout(() => follow(fetchGenerationJob(id, controller.signal)), 15_000);
				}
			}
		};
		if (uploaded) {
			if (jobId) follow(fetchGenerationJob(jobId, controller.signal));
			else setAudioError("Narration will appear here after you queue this book from My books.");
		} else if (params.indexed === "0")
			setAudioError(
				"Audio can be prepared after this edition is added to the catalog. You can keep reading.",
			);
		else if (jobId) follow(fetchGenerationJob(jobId, controller.signal));
		else if (params.state === "failed" || params.state === "canceled")
			setAudioError("Audio is unavailable. You can keep reading.");
		else {
			if (started.current?.id !== params.id)
				started.current = {
					id: params.id,
					promise: createGenerationJob(params.id),
				};
			follow(started.current.promise);
		}
		return () => {
			controller.abort();
			if (timer) clearTimeout(timer);
		};
	}, [accessDenied, jobId, params.id, params.state, params.indexed, uploaded, uploadLoaded]);

	if (accessDenied) {
		return (
			<View style={{ flex: 1, backgroundColor: colors.background }}>
				<Header showBack />
				<View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
					<Text accessibilityRole="alert" style={{ color: colors.textSecondary }}>Book not found</Text>
				</View>
			</View>
		);
	}

	const publishedAuthor = uploaded ? "user-book" : job?.author_slug;
	const publishedTitle = uploaded ? upload?.id : job?.title_slug;
	const ready = job?.state === "completed" && publishedAuthor && publishedTitle;
	const language = uploaded ? upload?.language : params.language;
	const bookTitle = uploaded ? upload?.title : params.title;
	const bookAuthor = uploaded ? upload?.author : params.author;
	const currentSection = sections[section];
	const chinese = Boolean((currentSection?.language ?? language)?.startsWith("zh"));
	const fontFamily = chinese
		? Platform.OS === "web"
			? '"Noto Serif CJK TC", "Noto Serif CJK SC", "Songti SC", SimSun, serif'
			: undefined
		: "Georgia";
	const firstChapter = chinese && !currentSection?.document
		? (currentSection?.blocks.findIndex(
				(block) => typeof block === "string" && CHINESE_CHAPTER.test(block.trim()),
			) ?? -1)
		: -1;
	return (
		<View style={{ flex: 1, backgroundColor: colors.background }}>
			<Header showBack title={bookTitle || "Read now"} />
			<View
				style={{
					padding: 16,
					borderBottomWidth: 1,
					borderColor: colors.separator,
				}}
			>
				{ready ? (
					<View>
						<Text
							accessibilityLiveRegion="polite"
							style={{
								color: colors.text,
								fontWeight: "600",
								marginBottom: 12,
							}}
						>
							🦉 Ready to soar · 100%
						</Text>
						<Pressable
							accessibilityRole="button"
							onPress={() =>
								router.push({
									pathname: "/read/[author]/[title]",
									params: {
										author: publishedAuthor,
										title: publishedTitle,
										autoplay: "1",
										rendition:
											job.mode === "expressive"
												? "chatterbox-af-heart"
												: chinese
													? "qwen3-serena"
													: "kokoro-af-heart",
									},
								})
							}
							style={{
								backgroundColor: colors.primary,
								borderRadius: 12,
								padding: 16,
								alignItems: "center",
							}}
						>
							<Text style={{ color: "white", fontWeight: "600", fontSize: 17 }}>
								Start Listening
							</Text>
						</Pressable>
					</View>
				) : (
					<View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
						<Animated.Text
							accessible={false}
							style={{ fontSize: 36, transform: [{ translateY: bob }] }}
						>
							🦉
						</Animated.Text>
						<View style={{ flex: 1 }} accessibilityLiveRegion="polite">
							<Text style={{ color: colors.text, fontSize: 17, fontWeight: "600" }}>
								{audioError ? "Taking a breather" : progress.verb}
								{!audioError && active ? ` · ${progress.percent}%` : ""}
							</Text>
							<Text
								style={{
									color: colors.textSecondary,
									lineHeight: 21,
									marginTop: 4,
								}}
							>
								{audioError || progress.detail}
							</Text>
							{active && (
								<View
									accessibilityRole="progressbar"
									accessibilityValue={{
										min: 0,
										max: 100,
										now: progress.percent,
									}}
									style={{
										height: 4,
										backgroundColor: colors.separator,
										borderRadius: 4,
										marginTop: 10,
									}}
								>
									<View
										style={{
											width: `${progress.percent}%`,
											height: 4,
											backgroundColor: colors.primary,
										}}
									/>
								</View>
							)}
						</View>
					</View>
				)}
			</View>
			{textError ? (
				<View style={{ padding: 24 }}>
					<Text accessibilityRole="alert" style={{ color: colors.text }}>
						{textError}
					</Text>
					<Pressable
						accessibilityRole="button"
						onPress={() => setAttempt((value) => value + 1)}
						style={{ paddingVertical: 16 }}
					>
						<Text style={{ color: colors.primary }}>Retry loading text</Text>
					</Pressable>
				</View>
			) : !currentSection ? (
				<ActivityIndicator
					accessibilityLabel="Opening book text"
					style={{ marginTop: 32 }}
					color={colors.primary}
				/>
			) : (
				<ScrollView
					ref={scroll}
					contentContainerStyle={{
						padding: 24,
						maxWidth: 760,
						width: "100%",
						alignSelf: "center",
					}}
				>
					<Text style={{ color: colors.textSecondary, marginBottom: 20 }}>
						{bookAuthor} · Section {section + 1} of {sections.length}
					</Text>
					{firstChapter > 0 && (
						<Pressable
							accessibilityRole="button"
							onPress={() =>
								scroll.current?.scrollTo({
									y: Math.max(0, storyOffset.current - 12),
									animated: false,
								})
							}
							style={{ paddingVertical: 12, marginBottom: 12 }}
						>
							<Text style={{ color: colors.primary }}>Jump to first chapter / 跳至正文</Text>
						</Pressable>
					)}
					{currentSection.document ? <SourceDocument section={currentSection} fontSize={19} /> : currentSection.blocks.map((block, index) => {
						if (typeof block !== "string") {
							return (
								<SourceArticleTable key={index} table={block} chinese={chinese} fontFamily={fontFamily} />
							);
						}
						const heading =
							index === 0 ||
							(chinese && block.length < 120 && CHINESE_CHAPTER.test(block.trim()));
						return (
							<Text
								key={index}
								selectable
								accessibilityRole={heading ? "header" : undefined}
								onLayout={
									index === firstChapter
										? (event) => {
												storyOffset.current = event.nativeEvent.layout.y;
											}
										: undefined
								}
								style={{
									color: colors.text,
									fontFamily,
									fontSize: heading ? 25 : 19,
									fontWeight: heading ? "600" : "400",
									lineHeight: chinese ? 34 : 31,
									marginBottom: 18,
								}}
							>
								{block}
							</Text>
						);
					})}
					<View
						style={{
							flexDirection: "row",
							justifyContent: "space-between",
							marginVertical: 16,
						}}
					>
						{[
							["Previous section", -1],
							["Next section", 1],
						].map(([label, step]) => (
							<Pressable
								key={label}
								accessibilityRole="button"
								disabled={section + Number(step) < 0 || section + Number(step) >= sections.length}
								onPress={() => {
									setSection((value) => value + Number(step));
									scroll.current?.scrollTo({ y: 0, animated: false });
								}}
								style={{
									padding: 12,
									opacity:
										section + Number(step) < 0 || section + Number(step) >= sections.length
											? 0.35
											: 1,
								}}
							>
								<Text style={{ color: colors.primary }}>{label}</Text>
							</Pressable>
						))}
					</View>
				</ScrollView>
			)}
		</View>
	);
}
