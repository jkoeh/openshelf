import { setAudioModeAsync } from "expo-audio";
import { useLocalSearchParams } from "expo-router";
import { List, Type } from "lucide-react-native";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, ScrollView, Text, View } from "react-native";
import AudioPlayerBar, { nextRate } from "../../../components/AudioPlayerBar";
import ChapterDropdown from "../../../components/ChapterDropdown";
import Header from "../../../components/Header";
import ReaderPlaybackNotice from "../../../components/ReaderPlaybackNotice";
import ReadingPane from "../../../components/ReadingPane";
import SettingsPanel from "../../../components/SettingsPanel";
import { useChapterPlayback } from "../../../hooks/useChapterPlayback";
import { useSyncEngine } from "../../../hooks/useSyncEngine";
import { useReadingProgress } from "../../../hooks/useReadingProgress";
import { useTheme } from "../../../hooks/useTheme";
import { useUploadedBookGate } from "../../../hooks/useUploadedBookGate";
import { ApiError, audioUrl, fetchBook, fetchBookBuilds, fetchPublishedEpub, fetchSection } from "../../../lib/api";
import { sectionDisplayTitle } from "../../../lib/format";
import { loadReaderData } from "../../../lib/reader-retry";
import { selectRendition } from "../../../lib/renditions";
import { sourceDocumentTiming } from "../../../lib/source-document-timing";
import { parseSourceEpub, type SourceSection } from "../../../lib/source-epub";
import {
  getSavedFontSize,
  getSavedPlaybackRate,
  getSavedProgress,
  isSyncEnabled as getIsSyncEnabled,
  saveFontSize,
  savePlaybackRate,
  saveProgress,
} from "../../../lib/storage";
import type { BookBuildsResponse, Manifest, SectionResponse } from "../../../types";

export default function ReaderPage() {
  const params = useLocalSearchParams<ReaderParams>();
  const uploaded = params.author === "user-book";
  const { ready, accountId, identityReady } = useUploadedBookGate(uploaded);
  const identity = accountId ?? (uploaded ? null : undefined);
  const started = useRef<string | null>(null);
  if (!ready || !identityReady) return <ActivityIndicator style={{ flex: 1 }} />;
  const routeKey = JSON.stringify([
    params.author,
    params.title,
    params.rendition,
    params.build,
    params.section,
    params.time,
    params.resume,
    params.autoplay,
  ]);
  return (
    <ReaderSession
      key={JSON.stringify([routeKey, identity])}
      params={params}
      accountId={identity}
      mayAutoplay={() => {
        if (!uploaded) return true;
        if (started.current === routeKey) return false;
        started.current = routeKey;
        return true;
      }}
    />
  );
}

type ReaderParams = {
  author: string;
  title: string;
  section?: string;
  time?: string;
  autoplay?: string;
  resume?: string;
  rendition?: string;
  build?: string;
};

function ReaderSession(props: {
  params: ReaderParams;
  accountId?: string | null;
  mayAutoplay: () => boolean;
}) {
  const { author, title } = props.params;
  const bookmark = useReadingProgress(`book/${author}/${title}`, props.accountId, "reader");
  if (!bookmark.ready) return <ActivityIndicator style={{ flex: 1 }} />;
  return <BookReader {...props} bookmark={bookmark} />;
}

const isAccessError = (error: unknown) =>
  error instanceof ApiError && [401, 403, 404].includes(error.status);

function BookReader({
  params: {
    author,
    title,
    section: sectionParam,
    time: timeParam,
    autoplay,
    resume,
    rendition: requestedRendition,
    build: requestedBuild,
  },
  accountId,
  bookmark,
  mayAutoplay,
}: {
  params: ReaderParams;
  accountId?: string | null;
  bookmark: ReturnType<typeof useReadingProgress>;
  mayAutoplay: () => boolean;
}) {
  const { colors } = useTheme();
  const uploaded = author === "user-book";
  const credentials = uploaded ? (accountId ? "same-origin" : "omit") : undefined;

  const [manifest, setManifest] = useState<Manifest | null>(null);
  const [buildSelection, setBuildSelection] = useState<BookBuildsResponse | null>(null);
  const [buildSelectionLoaded, setBuildSelectionLoaded] = useState(false);
  const [chapterData, setChapterData] = useState<SectionResponse | null>(null);
  const [documentSections, setDocumentSections] = useState<SourceSection[]>([]);
  const [pinnedBuild, setPinnedBuild] = useState<{
    section: number;
    rendition: string;
    build: string;
  } | null>(null);
  const [chapterOverride, setCurrentChapter] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryTarget, setRetryTarget] = useState<"book" | "build" | "section" | null>(null);
  const [bookRetry, setBookRetry] = useState(0);
  const [buildRetry, setBuildRetry] = useState(0);
  const [sectionRetry, setSectionRetry] = useState(0);
  const [accessDenied, setAccessDenied] = useState(false);
  const [fontSize, setFontSize] = useState(getSavedFontSize);
  const [showChapters, setShowChapters] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const preferenceAccount = uploaded ? accountId : undefined;
  const [rate, setRate] = useState(() => getSavedPlaybackRate(preferenceAccount));
  const [syncEnabled] = useState(getIsSyncEnabled);
  const scrollRef = useRef<ScrollView>(null);
  const sectionRequest = useRef<AbortController | null>(null);
  const handledFinish = useRef<string | null>(null);

  const resumeRequested = resume === "1" ||
    Boolean(accountId && !sectionParam && !timeParam && autoplay !== "1" && resume === undefined);
  const latest = resumeRequested ? bookmark.progress : null;
  const retained = !requestedRendition && !requestedBuild && latest?.rendition && latest.build &&
    manifest?.renditions[latest.rendition]?.available_builds?.includes(latest.build) ? latest : null;
  const renditionParam = requestedRendition ?? retained?.rendition ?? undefined;
  const buildParam = requestedBuild ?? retained?.build ?? undefined;
  const activeRendition = useMemo(
    () => (manifest ? selectRendition(manifest, renditionParam) : null),
    [manifest, renditionParam],
  );
  const requiresBuildSelection = Boolean(
    buildParam &&
      activeRendition &&
      buildParam !== activeRendition.rendition.current_build,
  );
  const activeBuild = useMemo(() => {
    if (!requiresBuildSelection || !buildParam || !activeRendition || !buildSelection) {
      return null;
    }
    return (
      buildSelection.renditions[activeRendition.key]?.builds.find(
        (option) => option.build === buildParam,
      ) ?? null
    );
  }, [activeRendition, buildParam, buildSelection, requiresBuildSelection]);
  const resolvedBuild = buildParam ?? activeRendition?.rendition.current_build;
  const activeChapters = requiresBuildSelection
    ? (activeBuild?.sections ?? [])
    : (activeRendition?.rendition.sections ?? []);
  const renditionKey = activeRendition?.key;
  const progress = useMemo(() => {
    if (!resumeRequested || !renditionKey || !resolvedBuild || !activeChapters.length) return null;
    const saved = latest?.rendition === renditionKey && latest.build === resolvedBuild
      ? latest : getSavedProgress(author, title, renditionKey, resolvedBuild, accountId);
    if (!saved || !activeChapters.some(({ sequence }) => sequence === saved.section)) return null;
    return saved;
  }, [resumeRequested, author, title, renditionKey, resolvedBuild, accountId, latest, activeChapters]);
  const currentChapter =
    chapterOverride ?? progress?.section ?? (Number.parseInt(sectionParam ?? "", 10) || 1);
  const resumeTime = progress?.audioTime ?? (uploaded ? undefined : Number.parseFloat(timeParam ?? ""));
  const initialScroll = chapterOverride === null && autoplay !== "1" ? progress?.scroll ?? 0 : 0;
  const formatted = useMemo(() => {
    if (!documentSections.length || !chapterData || chapterData.sequence !== currentChapter) return;
    // Credits are generated for the audio build and have no matching EPUB spine item.
    const narratedChapters = activeChapters.filter(({ section_type }) =>
      section_type !== "opening_credits" && section_type !== "closing_credits");
    if (narratedChapters.length !== documentSections.length) return;
    const index = narratedChapters.findIndex(({ sequence }) => sequence === currentChapter);
    const section = documentSections[index];
    if (!section?.document) return;
    const timing = sourceDocumentTiming(section, chapterData);
    return timing ? { section, timing } : undefined;
  }, [activeChapters, chapterData, currentChapter, documentSections]);

  const audioSrc =
    !accessDenied && author && title && pinnedBuild?.section === currentChapter
      ? audioUrl(author, title, currentChapter, pinnedBuild.rendition, pinnedBuild.build)
      : null;
  const playback = useChapterPlayback(
    audioSrc, rate, resumeTime, autoplay === "1" || Boolean(!uploaded && timeParam && resumeTime && resumeTime > 0), mayAutoplay,
  );
  const { player, status, start, pause, beginChapter, shouldContinue } = playback;
  const chapterIndex = activeChapters.findIndex(({ sequence }) => sequence === currentChapter);
  const previousChapter = activeChapters[chapterIndex - 1]?.sequence;
  const followingChapter = chapterIndex < 0 ? undefined : activeChapters[chapterIndex + 1]?.sequence;

  // Sync engine — reads player.currentTime directly via rAF, not via status
  const sync = useSyncEngine(
    author,
    title,
    currentChapter,
    player,
    syncEnabled,
    chapterData?.words,
    Platform.OS === "web" ? undefined : status.currentTime,
  );

  // Enable background audio and lock screen controls
  useEffect(() => {
    setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: !uploaded,
      interruptionMode: "doNotMix",
    });
  }, [uploaded]);

  useLayoutEffect(() => {
    if (!uploaded || Platform.OS !== "web" || typeof window === "undefined") return;
    const stop = () => player.remove();
    window.addEventListener("pagehide", stop);
    return () => {
      window.removeEventListener("pagehide", stop);
      stop();
    };
  }, [player, uploaded]);

  // Set lock screen metadata when manifest loads
  useEffect(() => {
    if (uploaded || !manifest || !status.isLoaded) return;
    const chInfo = activeChapters.find((section) => section.sequence === currentChapter);
    player.setActiveForLockScreen(true, {
      title: chInfo ? sectionDisplayTitle(chInfo) : manifest.title,
      artist: manifest.author,
      albumTitle: manifest.title,
    });
    return () => {
      try {
        player.clearLockScreenControls();
      } catch {
        // Player may already be released by expo-audio during source switches/unmount.
      }
    };
  }, [uploaded, manifest, activeChapters, currentChapter, status.isLoaded, player]);

  // Keyboard shortcuts (web only)
  useEffect(() => {
    if (Platform.OS !== "web" || !status.isLoaded) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.target instanceof HTMLElement && e.target.closest('[role="region"][tabindex="0"]')) return;
      if (e.key === " ") {
        e.preventDefault();
        if (status.playing) pause();
        else start();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        player.seekTo(Math.max(0, status.currentTime - 10));
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        player.seekTo(Math.min(status.duration, status.currentTime + 10));
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [player, status.isLoaded, status.playing, status.currentTime, status.duration, pause, start]);

  // Fetch manifest.
  useEffect(() => {
    if (!author || !title) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setRetryTarget(null);
    setManifest(null);
    setBuildSelection(null);
    setBuildSelectionLoaded(false);
    setChapterData(null);
    setPinnedBuild(null);
    loadReaderData((signal) => fetchBook(author, title, true, signal, credentials), controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setManifest(data);
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          if (uploaded && isAccessError(e)) setAccessDenied(true);
          setError("Couldn’t load this book.");
          setRetryTarget("book");
          setLoading(false);
        }
      });

    return () => controller.abort();
  }, [author, title, uploaded, credentials, bookRetry]);

  useEffect(() => {
    if (!uploaded || !manifest || accessDenied) return;
    const controller = new AbortController();
    fetchPublishedEpub(author, title, controller.signal, credentials)
      .then((bytes) => {
        if (controller.signal.aborted) return;
        const sections = parseSourceEpub(bytes);
        if (sections.every((section) => section.document)) setDocumentSections(sections);
      })
      .catch(() => {
        // The pinned section response remains available if EPUB layout cannot be loaded.
      });
    return () => controller.abort();
  }, [author, title, uploaded, manifest, accessDenied, credentials]);

  useEffect(() => {
    if (!author || !title) return;
    const controller = new AbortController();
    setBuildSelection(null);
    setBuildSelectionLoaded(!requiresBuildSelection);

    if (requiresBuildSelection) {
      setLoading(true);
      setError(null);
      setRetryTarget(null);
      loadReaderData((signal) => fetchBookBuilds(author, title, signal, credentials), controller.signal)
        .then((data) => {
          if (!controller.signal.aborted) setBuildSelection(data);
        })
        .catch((e) => {
          if (!controller.signal.aborted) {
            if (uploaded && isAccessError(e)) {
              setManifest(null);
              setAccessDenied(true);
            }
            setError("Couldn’t load the selected build.");
            setRetryTarget("build");
            setLoading(false);
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) setBuildSelectionLoaded(true);
        });
    }

    return () => controller.abort();
  }, [author, title, requiresBuildSelection, uploaded, credentials, buildRetry]);

  useEffect(() => {
    if (manifest && !activeRendition) {
      setError("No playable rendition found");
      setLoading(false);
    }
  }, [manifest, activeRendition]);

  useEffect(() => {
    if (!manifest || !activeRendition || !requiresBuildSelection || !buildSelectionLoaded || !buildSelection) return;
    if (!activeBuild) {
      setError("Selected build not found");
      setLoading(false);
    }
  }, [manifest, activeRendition, requiresBuildSelection, buildSelectionLoaded, buildSelection, activeBuild]);

  // Fetch chapter text when chapter changes
  useEffect(() => {
    if (accessDenied || !author || !title || !manifest || !renditionKey) return;
    if (requiresBuildSelection && !buildSelectionLoaded) return;
    if (requiresBuildSelection && !activeBuild) return;
    if (!resolvedBuild) return;
    const controller = new AbortController();
    sectionRequest.current = controller;
    setLoading(true);
    setError(null);
    setRetryTarget(null);
    setChapterData(null);
    const pin = { section: currentChapter, rendition: renditionKey, build: resolvedBuild };
    loadReaderData(async (signal, retry) => {
      const data = await fetchSection(
        author, title, currentChapter, renditionKey, resolvedBuild, signal, credentials, retry || sectionRetry > 0,
      );
      if (data.sequence !== currentChapter) throw new TypeError("Unexpected chapter response");
      return data;
    }, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setChapterData(data);
        setPinnedBuild(pin);
        scrollRef.current?.scrollTo({ y: 0, animated: false });
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        if (uploaded && isAccessError(e)) {
          setManifest(null);
          setChapterData(null);
          setPinnedBuild(null);
          setAccessDenied(true);
        }
        setError("Couldn’t load this chapter.");
        setRetryTarget("section");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => {
      controller.abort();
      if (sectionRequest.current === controller) sectionRequest.current = null;
    };
  }, [
    author,
    title,
    manifest,
    renditionKey,
    currentChapter,
    requiresBuildSelection,
    buildSelectionLoaded,
    activeBuild,
    resolvedBuild,
    uploaded,
    accessDenied,
    credentials,
    sectionRetry,
  ]);

  // Sample at whole seconds while playing. Recreating an interval on every
  // status tick starves the timer. Pause and seeks save the precise time.
  const { save, flush } = bookmark;
  const scrollPosition = useRef<{ section: number; fraction: number } | null>(null);
  const lastSample = useRef<{ section: number; time: number; playing: boolean } | null>(null);
  const record = useCallback((time: number, immediate: boolean) => {
    if (!pinnedBuild || pinnedBuild.section !== currentChapter || !Number.isFinite(time) || time < 0) return;
    const { rendition, build } = pinnedBuild;
    const scroll = scrollPosition.current?.section === currentChapter ? scrollPosition.current.fraction : initialScroll;
    const position = { section: currentChapter, audioTime: time, scroll, rendition, build };
    if (accountId) save(position, immediate);
    else if (!uploaded) saveProgress(author, title, rendition, build, {
      ...position, updatedAt: new Date().toISOString(),
    });
  }, [author, title, currentChapter, pinnedBuild, accountId, uploaded, save, initialScroll]);

  // A reader can move through text without ever loading or playing audio.
  useEffect(() => {
    if (chapterOverride === null || chapterData?.sequence !== chapterOverride) return;
    lastSample.current = { section: chapterOverride, time: 0, playing: false };
    record(0, true);
  }, [chapterOverride, chapterData, record]);

  useEffect(() => {
    if (!audioSrc || !status.isLoaded || chapterData?.sequence !== currentChapter) return;
    const time = status.currentTime;
    const previous = lastSample.current;
    const changed = previous && previous.section !== currentChapter;
    if (!status.playing && !previous && (!time || Math.abs(time - (resumeTime ?? 0)) < 0.05)) return;
    if (!changed && previous && previous.playing === status.playing &&
        (status.playing ? Math.floor(previous.time) === Math.floor(time) : previous.time === time)) return;
    lastSample.current = { section: currentChapter, time, playing: status.playing };
    record(time, !status.playing || Boolean(changed));
  }, [record, audioSrc, chapterData, currentChapter, resumeTime, status.isLoaded, status.currentTime, status.playing]);

  useEffect(() => () => flush(), [currentChapter, flush]);

  const onReadingScroll = (fraction: number) => {
    if (chapterData?.sequence !== currentChapter) return;
    scrollPosition.current = { section: currentChapter, fraction };
    const fallback = chapterOverride === null ? progress?.audioTime ?? 0 : 0;
    if (!status.playing) record(status.isLoaded ? status.currentTime : fallback, false);
  };

  const handleFontSizeChange = useCallback((size: number) => {
    setFontSize(size);
    saveFontSize(size);
  }, []);

  const selectChapter = useCallback((section: number, play: boolean) => {
    sectionRequest.current?.abort();
    beginChapter(play);
    setLoading(true);
    setChapterData(null);
    setPinnedBuild(null);
    setSectionRetry(0);
    setCurrentChapter(section);
  }, [beginChapter]);

  useEffect(() => {
    if (!audioSrc || !status.didJustFinish || !shouldContinue() || followingChapter === undefined ||
        handledFinish.current === status.id) return;
    handledFinish.current = status.id;
    selectChapter(followingChapter, true);
  }, [audioSrc, status.didJustFinish, status.id, followingChapter, selectChapter, shouldContinue]);

  const goToChapter = (section: number) => {
    if (section !== currentChapter) selectChapter(section, shouldContinue());
  };

  const handlePlayPause = useCallback(() => {
    if (status.playing) pause();
    else if (status.isLoaded) start();
  }, [pause, start, status.isLoaded, status.playing]);

  const handleSeek = useCallback(
    (seconds: number) => {
      if (status.isLoaded) void player.seekTo(seconds);
    },
    [player, status.isLoaded],
  );

  // Tap-to-seek: press a word → seek audio to that word's start time
  const handleWordPress = useCallback(
    (wordIndex: number) => {
      const word = sync.words[wordIndex];
      if (!word || !status.isLoaded) return;
      void player.seekTo(word.start);
      if (!status.playing) start();
    },
    [sync.words, player, start, status.isLoaded, status.playing],
  );

  const handleRateChange = useCallback(() => {
    const newRate = nextRate(rate);
    setRate(newRate);
    savePlaybackRate(newRate, preferenceAccount);
  }, [rate, preferenceAccount]);

  if (uploaded && accessDenied) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.background }}>
        <Header showBack />
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <Text accessibilityRole="alert" style={{ color: colors.textSecondary }}>Book not found</Text>
        </View>
      </View>
    );
  }

  if (!author || !title) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.background }}>
        <Header title="Error" showBack />
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <Text style={{ color: colors.textSecondary }}>Invalid book URL</Text>
        </View>
      </View>
    );
  }

  const chapterInfo = activeChapters.find((section) => section.sequence === currentChapter);
  const headerTitle = chapterInfo ? sectionDisplayTitle(chapterInfo) : "Loading...";

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <Header
        title={headerTitle}
        showBack
        rightElement={
          <View style={{ flexDirection: "row", alignItems: "center", gap: 16 }}>
            {manifest ? (
              <Pressable onPress={() => setShowChapters(true)} hitSlop={8}>
                <List size={22} color={colors.primary} strokeWidth={2.4} />
              </Pressable>
            ) : null}
            <Pressable onPress={() => setShowSettings(true)} hitSlop={8}>
              <Type size={20} color={colors.primary} strokeWidth={2.4} />
            </Pressable>
          </View>
        }
      />

      {loading ? (
        <ActivityIndicator style={{ flex: 1 }} color={colors.primary} />
      ) : error ? (
        <View style={{ flex: 1, justifyContent: "center" }}>
          <ReaderPlaybackNotice
            message={error}
            retryLabel={retryTarget === "section" ? "Retry chapter" : "Retry"}
            onRetry={retryTarget === "section" ? () => setSectionRetry((value) => value + 1)
              : retryTarget === "build" ? () => setBuildRetry((value) => value + 1)
              : retryTarget === "book" ? () => setBookRetry((value) => value + 1) : undefined}
          />
        </View>
      ) : chapterData?.sequence === currentChapter ? (
        <ReadingPane
          key={currentChapter}
          initialScroll={initialScroll}
          playing={status.playing}
          onReadingScroll={onReadingScroll}
          ref={scrollRef}
          heading={chapterData.heading}
          chunks={chapterData.chunks}
          fontSize={fontSize}
          words={sync.words}
          activeWordIndex={sync.activeWordIndex}
          activeChunkIndex={sync.activeChunkIndex}
          onWordPress={syncEnabled ? handleWordPress : undefined}
          formatted={formatted}
        />
      ) : null}

      {playback.audioExhausted ? (
        <ReaderPlaybackNotice message="Couldn’t load this chapter’s audio." retryLabel="Retry audio" onRetry={playback.retryAudio} />
      ) : playback.autoplayBlocked ? (
        <ReaderPlaybackNotice message="Press Play to continue listening." />
      ) : audioSrc && !status.isLoaded ? (
        <ReaderPlaybackNotice message={playback.audioRetrying ? "Reconnecting to audio…" : "Loading audio…"} />
      ) : null}

      {/* Audio player bar */}
      <AudioPlayerBar
        playing={status.playing}
        currentTime={status.currentTime}
        duration={status.duration}
        playbackRate={rate}
        isLoaded={status.isLoaded}
        onPlayPause={handlePlayPause}
        onSeek={handleSeek}
        onPrev={() => { if (previousChapter !== undefined) goToChapter(previousChapter); }}
        onNext={() => { if (followingChapter !== undefined) goToChapter(followingChapter); }}
        onRateChange={handleRateChange}
        canPrev={previousChapter !== undefined}
        canNext={followingChapter !== undefined}
      />

      {/* Modals */}
      {activeRendition ? (
        <ChapterDropdown
          visible={showChapters}
          onClose={() => setShowChapters(false)}
          sections={activeChapters}
          currentSection={currentChapter}
          onSelect={goToChapter}
        />
      ) : null}
      <SettingsPanel
        visible={showSettings}
        onClose={() => setShowSettings(false)}
        fontSize={fontSize}
        onFontSizeChange={handleFontSizeChange}
      />
    </View>
  );
}
