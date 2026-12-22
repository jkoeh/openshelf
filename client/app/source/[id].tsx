import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
	AccessibilityInfo,
	ActivityIndicator,
	Animated,
	type NativeScrollEvent,
	type NativeSyntheticEvent,
	Platform,
	Pressable,
	ScrollView,
	Text,
	View,
} from "react-native";
import Header from "../../components/Header";
import SourceArticleTable from "../../components/SourceArticleTable";
import SourceDocument from "../../components/SourceDocument";
import { useReadingProgress } from "../../hooks/useReadingProgress";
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
	const { ready, accountId, identityReady } = useUploadedBookGate(uploaded);
	if (!ready) return null;
	return (
		<SourceReaderView
			key={JSON.stringify([params.id, uploaded, uploaded ? accountId : null])}
			params={params}
			uploaded={uploaded}
			accountId={accountId ?? (identityReady ? null : undefined)}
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
	accountId,
}: {
	params: SourceReaderParams;
	uploaded: boolean;
	accountId: string | null | undefined;
}) {
	const router = useRouter();
	const { colors } = useTheme();
	const [upload, setUpload] = useState<UserUpload | null>(null);
	const [accessDenied, setAccessDenied] = useState(uploaded && !accountId);
	const [sections, setSections] = useState<SourceSection[]>([]);
	const [position, setPosition] = useState({ section: 0, fraction: 0 });
	const { section } = position;
	const [job, setJob] = useState<GenerationJob | null>(null);
	const [audioError, setAudioError] = useState("");
	const [textError, setTextError] = useState("");
	const [attempt, setAttempt] = useState(0);
	const scroll = useRef<ScrollView>(null);
	const scrollLayout = useRef({ viewport: 0, content: 0 });
	const restored = useRef<typeof position | null>(null);
	const scrollInputUntil = useRef(0);
	const lastScroll = useRef(0);
	const interacted = useRef(false);
	const progressScope = useRef<{ accountId: typeof accountId; sections: SourceSection[] } | null>(null);
	const hasLoadedPosition = useRef(false);
	const storyOffset = useRef(0);
	const bob = useRef(new Animated.Value(0)).current;
	const started = useRef<{
		id: string;
		promise: Promise<GenerationJob>;
	} | null>(null);
	const progress = audioCreation(job);
	const jobId = uploaded ? upload?.job_id : params.job;
	const uploadLoaded = upload !== null;
	const syncAccount = accessDenied || (uploaded && !uploadLoaded) ? undefined : accountId;
	const { ready: positionReady, progress: savedPosition, save, flush } = useReadingProgress(
		`${uploaded ? "upload" : "source"}/${params.id}`,
		syncAccount,
		"reader",
	);
	const active =
		(!uploaded || Boolean(jobId)) &&
		!audioError &&
		(!job || job.state === "queued" || job.state === "running");

	useLayoutEffect(() => {
		const previous = progressScope.current;
		if (previous?.accountId !== syncAccount || previous?.sections !== sections) {
			progressScope.current = { accountId: syncAccount, sections };
			hasLoadedPosition.current = false;
			if (previous?.sections !== sections || previous?.accountId !== undefined) {
				interacted.current = false;
				scrollInputUntil.current = 0;
				setPosition({ section: 0, fraction: 0 });
			}
		}
		if (!positionReady || !sections.length || hasLoadedPosition.current) return;
		hasLoadedPosition.current = true;
		if (!savedPosition || interacted.current) return;
		setPosition({
			section: Math.max(0, Math.min(sections.length - 1, savedPosition.section - 1)),
			fraction: Math.max(0, Math.min(1, savedPosition.scroll)),
		});
	}, [positionReady, savedPosition, sections, syncAccount]);

	const restoreScroll = useCallback(() => {
		const { viewport, content } = scrollLayout.current;
		if (restored.current === position || !scroll.current || !viewport || !content) return;
		const offset = position.fraction * Math.max(0, content - viewport);
		restored.current = position;
		lastScroll.current = offset;
		scrollInputUntil.current = 0;
		scroll.current.scrollTo({ y: offset, animated: false });
	}, [position]);
	useLayoutEffect(restoreScroll, [restoreScroll]);

	const markScrollInput = useCallback(() => {
		scrollInputUntil.current = Date.now() + 1200;
	}, []);
	const attachScroll = useCallback((view: ScrollView | null) => {
		scroll.current = view;
		scrollLayout.current = { viewport: 0, content: 0 };
		restored.current = null;
		lastScroll.current = 0;
		scrollInputUntil.current = 0;
		storyOffset.current = 0;
		if (!view) return;
		const node = Platform.OS === "web" ? (view.getScrollableNode() as HTMLElement) : null;
		const markScrollKey = (event: KeyboardEvent) => {
			if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) {
				markScrollInput();
			}
		};
		node?.addEventListener("wheel", markScrollInput, { passive: true });
		node?.addEventListener("touchmove", markScrollInput, { passive: true });
		node?.addEventListener("pointerdown", markScrollInput, { passive: true });
		node?.addEventListener("keydown", markScrollKey);
		return () => {
			scroll.current = null;
			node?.removeEventListener("wheel", markScrollInput);
			node?.removeEventListener("touchmove", markScrollInput);
			node?.removeEventListener("pointerdown", markScrollInput);
			node?.removeEventListener("keydown", markScrollKey);
		};
	}, [markScrollInput]);

	const saveSourcePosition = (index: number, fraction: number, immediate = false) => {
		interacted.current = true;
		save(
			{ section: index + 1, audioTime: 0, scroll: fraction, rendition: null, build: null },
			immediate,
		);
	};
	const recordLayout = (field: "viewport" | "content", height: number) => {
		if (scrollLayout.current[field] !== height) {
			scrollLayout.current[field] = height;
			scrollInputUntil.current = 0;
		}
		restoreScroll();
	};
	const onScroll = ({ nativeEvent: event }: NativeSyntheticEvent<NativeScrollEvent>) => {
		const range = Math.max(0, event.contentSize.height - event.layoutMeasurement.height);
		const { viewport, content } = scrollLayout.current;
		const geometryChanged = Math.abs(range - Math.max(0, content - viewport)) > 1;
		const y = Math.max(0, Math.min(range, event.contentOffset.y));
		const moved = Math.abs(y - lastScroll.current) > 0.5;
		lastScroll.current = y;
		if (
			range && moved && !geometryChanged &&
			restored.current === position && Date.now() <= scrollInputUntil.current
		) {
			markScrollInput();
			saveSourcePosition(section, y / range);
		}
	};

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
						onPress={() => {
							flush();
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
							});
						}}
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
					key={section}
					ref={attachScroll}
					onLayout={({ nativeEvent }) => recordLayout("viewport", nativeEvent.layout.height)}
					onContentSizeChange={(_width, height) => recordLayout("content", height)}
					onScroll={onScroll}
					onScrollBeginDrag={markScrollInput}
					scrollEventThrottle={32}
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
							onPress={() => {
								const { viewport, content } = scrollLayout.current;
								const range = Math.max(0, content - viewport);
								const y = Math.max(0, Math.min(range, storyOffset.current - 12));
								if (y > 0) saveSourcePosition(section, y / range, true);
								scrollInputUntil.current = 0;
								scroll.current?.scrollTo({ y, animated: false });
							}}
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
									const next = section + Number(step);
									saveSourcePosition(next, 0, true);
									setPosition({ section: next, fraction: 0 });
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
