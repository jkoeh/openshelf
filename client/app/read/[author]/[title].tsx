import { setAudioModeAsync, useAudioPlayer, useAudioPlayerStatus } from "expo-audio";
import { useLocalSearchParams } from "expo-router";
import { List, Type } from "lucide-react-native";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, AppState, Platform, Pressable, ScrollView, Text, View } from "react-native";
import AudioPlayerBar, { nextRate } from "../../../components/AudioPlayerBar";
import ChapterDropdown from "../../../components/ChapterDropdown";
import Header from "../../../components/Header";
import ReadingPane from "../../../components/ReadingPane";
import SettingsPanel from "../../../components/SettingsPanel";
import { useSyncEngine } from "../../../hooks/useSyncEngine";
import { useTheme } from "../../../hooks/useTheme";
import { useUploadedBookGate } from "../../../hooks/useUploadedBookGate";
import { ApiError, audioUrl, fetchBook, fetchBookBuilds, fetchPublishedEpub, fetchSection } from "../../../lib/api";
import {
  nextAutoplaySectionAfterFinish,
  shouldPlayPendingSection,
} from "../../../lib/chapter-autoplay";
import { sectionDisplayTitle } from "../../../lib/format";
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
  const { ready, accountId } = useUploadedBookGate(uploaded);
  const started = useRef<string | null>(null);
  if (!ready) return null;
  const routeKey = JSON.stringify([
    params.author,
    params.title,
    params.rendition,
    params.build,
    params.section,
  ]);
  return (
    <BookReader
      key={JSON.stringify([routeKey, uploaded ? accountId : undefined])}
      params={params}
      accountId={uploaded ? accountId : undefined}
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

function BookReader({
  params: {
    author,
    title,
    section: sectionParam,
    time: timeParam,
    autoplay,
    resume,
    rendition: renditionParam,
    build: buildParam,
  },
  accountId,
  mayAutoplay,
}: {
  params: ReaderParams;
  accountId?: string | null;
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
  const [accessDenied, setAccessDenied] = useState(false);
  const [fontSize, setFontSize] = useState(getSavedFontSize);
  const [showChapters, setShowChapters] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [rate, setRate] = useState(() => getSavedPlaybackRate(accountId));
  const [syncEnabled] = useState(getIsSyncEnabled);
  const scrollRef = useRef<ScrollView>(null);
  const initialAutoplayDone = useRef(false);
  const pendingAutoplaySection = useRef<number | null>(null);
  const handledFinishKey = useRef<string | null>(null);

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
  const totalChapters = activeChapters.length;
  const renditionKey = activeRendition?.key;
  const progress = useMemo(
    () =>
      uploaded && resume === "1" && author && title && renditionKey && resolvedBuild
        ? getSavedProgress(author, title, renditionKey, resolvedBuild, accountId)
        : null,
    [uploaded, resume, author, title, renditionKey, resolvedBuild, accountId],
  );
  const currentChapter =
    chapterOverride ?? progress?.section ?? (Number.parseInt(sectionParam ?? "", 10) || 1);
  const resumeTime = uploaded ? progress?.audioTime : Number.parseFloat(timeParam ?? "");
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
  const player = useAudioPlayer(audioSrc, { updateInterval: 50, crossOrigin: "anonymous" });
  const status = useAudioPlayerStatus(player);

  // Sync engine — reads player.currentTime directly via rAF, not via status
  const sync = useSyncEngine(
    author,
    title,
    currentChapter,
    player,
    syncEnabled,
    chapterData?.words,
    status.currentTime,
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
    if (Platform.OS !== "web" || (uploaded && !audioSrc)) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.target instanceof HTMLElement && e.target.closest('[role="region"][tabindex="0"]')) return;
      if (e.key === " ") {
        e.preventDefault();
        if (status.playing) player.pause();
        else player.play();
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
  }, [player, status.playing, status.currentTime, status.duration, uploaded, audioSrc]);

  // Set playback rate when player loads or rate changes
  useEffect(() => {
    if (player && status.isLoaded) {
      player.setPlaybackRate(rate);
    }
  }, [player, status.isLoaded, rate]);

  // Seek to saved time on initial load (continue from progress)
  const initialSeekDone = useRef(false);
  useEffect(() => {
    if (resumeTime && status.isLoaded && audioSrc && !initialSeekDone.current) {
      initialSeekDone.current = true;
      if (resumeTime > 0) {
        player.seekTo(resumeTime);
        if (mayAutoplay()) player.play();
      }
    }
  }, [resumeTime, status.isLoaded, audioSrc, player, mayAutoplay]);

  // Auto-play on first load if autoplay param is set
  useEffect(() => {
    if (
      autoplay === "1" &&
      status.isLoaded &&
      audioSrc &&
      pinnedBuild?.section === currentChapter &&
      !initialAutoplayDone.current
    ) {
      initialAutoplayDone.current = true;
      if (mayAutoplay()) player.play();
    }
  }, [autoplay, status.isLoaded, audioSrc, pinnedBuild?.section, currentChapter, player, mayAutoplay]);

  // Auto-advance to next chapter when audio finishes
  useEffect(() => {
    if (!status.didJustFinish) {
      handledFinishKey.current = null;
      return;
    }

    const transition = nextAutoplaySectionAfterFinish({
      didJustFinish: status.didJustFinish,
      currentSection: currentChapter,
      totalSections: totalChapters,
      pinnedSection: pinnedBuild?.section,
      rendition: pinnedBuild?.rendition,
      build: pinnedBuild?.build,
      handledFinishKey: handledFinishKey.current,
      pendingAutoplaySection: pendingAutoplaySection.current,
    });

    if (!transition) return;
    handledFinishKey.current = transition.handledFinishKey;
    pendingAutoplaySection.current = transition.pendingAutoplaySection;
    setCurrentChapter(transition.nextSection);
  }, [status.didJustFinish, totalChapters, currentChapter, pinnedBuild]);

  // When chapter changes and audio was playing, auto-play the new chapter
  useEffect(() => {
    if (
      shouldPlayPendingSection({
        pendingAutoplaySection: pendingAutoplaySection.current,
        currentSection: currentChapter,
        pinnedSection: pinnedBuild?.section,
        isLoaded: status.isLoaded,
        hasAudioSource: Boolean(audioSrc),
      })
    ) {
      player.play();
      pendingAutoplaySection.current = null;
    }
  }, [currentChapter, pinnedBuild?.section, status.isLoaded, audioSrc, player]);

  // Fetch manifest.
  useEffect(() => {
    if (!author || !title) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setManifest(null);
    setBuildSelection(null);
    setBuildSelectionLoaded(false);
    setChapterData(null);
    setPinnedBuild(null);
    fetchBook(author, title, false, controller.signal, credentials)
      .then((data) => {
        if (!controller.signal.aborted) setManifest(data);
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          setError(uploaded ? "Book not found" : e instanceof Error ? e.message : "Failed to load book");
          setLoading(false);
        }
      });

    return () => controller.abort();
  }, [author, title, uploaded, credentials]);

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
      fetchBookBuilds(author, title, controller.signal, credentials)
        .then((data) => {
          if (!controller.signal.aborted) setBuildSelection(data);
        })
        .catch((e) => {
          if (!controller.signal.aborted) {
            if (uploaded && e instanceof ApiError && [401, 403, 404].includes(e.status)) {
              setManifest(null);
              setAccessDenied(true);
            }
            setError(e instanceof Error ? e.message : "Failed to load build selection");
            setLoading(false);
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) setBuildSelectionLoaded(true);
        });
    }

    return () => controller.abort();
  }, [author, title, requiresBuildSelection, uploaded, credentials]);

  useEffect(() => {
    if (manifest && !activeRendition) {
      setError("No playable rendition found");
      setLoading(false);
    }
  }, [manifest, activeRendition]);

  useEffect(() => {
    if (!manifest || !activeRendition || !requiresBuildSelection || !buildSelectionLoaded) return;
    if (!activeBuild) {
      setError("Selected build not found");
      setLoading(false);
    }
  }, [manifest, activeRendition, requiresBuildSelection, buildSelectionLoaded, activeBuild]);

  // Fetch chapter text when chapter changes
  useEffect(() => {
    if (accessDenied || !author || !title || !manifest || !renditionKey) return;
    if (requiresBuildSelection && !buildSelectionLoaded) return;
    if (requiresBuildSelection && !activeBuild) return;
    if (!resolvedBuild) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setChapterData(null);
    const pin = { section: currentChapter, rendition: renditionKey, build: resolvedBuild };
    if (!uploaded) setPinnedBuild(pin);
    fetchSection(
      author, title, currentChapter, renditionKey, resolvedBuild, controller.signal, credentials,
    )
      .then((data) => {
        if (controller.signal.aborted) return;
        setChapterData(data);
        if (uploaded) setPinnedBuild(pin);
        scrollRef.current?.scrollTo({ y: 0, animated: false });
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        if (uploaded && e instanceof ApiError && [401, 403, 404].includes(e.status)) {
          setManifest(null);
          setChapterData(null);
          setPinnedBuild(null);
          setAccessDenied(true);
        }
        setError(e instanceof Error ? e.message : "Failed to load section");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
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
  ]);

  // Save progress every 10s while playing
  useEffect(() => {
    if (!author || !title || !pinnedBuild || pinnedBuild.section !== currentChapter || !status.playing) return;
    const interval = setInterval(() => {
      saveProgress(
        author,
        title,
        pinnedBuild.rendition,
        pinnedBuild.build,
        {
          section: currentChapter,
          audioTime: status.currentTime,
          updatedAt: new Date().toISOString(),
        },
        accountId,
      );
    }, 10000);
    return () => clearInterval(interval);
  }, [author, title, pinnedBuild, currentChapter, status.playing, status.currentTime, accountId]);

  // Save progress on chapter change
  useEffect(() => {
    if (!author || !title || !pinnedBuild || pinnedBuild.section !== currentChapter || status.currentTime <= 0) return;
    saveProgress(
      author,
      title,
      pinnedBuild.rendition,
      pinnedBuild.build,
      {
        section: currentChapter,
        audioTime: status.currentTime,
        updatedAt: new Date().toISOString(),
      },
      accountId,
    );
  }, [author, title, pinnedBuild, currentChapter, status.currentTime, accountId]);

  // Save progress when app goes to background
  useEffect(() => {
    const sub = AppState.addEventListener("change", (nextState) => {
      if (
        nextState !== "active" &&
        author &&
        title &&
        pinnedBuild?.section === currentChapter &&
        status.currentTime > 0
      ) {
        saveProgress(
          author,
          title,
          pinnedBuild.rendition,
          pinnedBuild.build,
          {
            section: currentChapter,
            audioTime: status.currentTime,
            updatedAt: new Date().toISOString(),
          },
          accountId,
        );
      }
    });
    return () => sub.remove();
  }, [author, title, pinnedBuild, currentChapter, status.currentTime, accountId]);

  const handleFontSizeChange = useCallback((size: number) => {
    setFontSize(size);
    saveFontSize(size);
  }, []);

  const goToChapter = useCallback(
    (num: number) => {
      if (totalChapters === 0) return;
      const clamped = Math.max(1, Math.min(num, totalChapters));
      if (clamped !== currentChapter) {
        // If audio was playing, flag to auto-play new chapter
        if (status.playing) {
          pendingAutoplaySection.current = clamped;
        }
        player.pause();
        setCurrentChapter(clamped);
      }
    },
    [totalChapters, currentChapter, status.playing, player],
  );

  const handlePlayPause = useCallback(() => {
    if (status.playing) {
      player.pause();
    } else {
      player.play();
    }
  }, [player, status.playing]);

  const handleSeek = useCallback(
    (seconds: number) => {
      player.seekTo(seconds);
    },
    [player],
  );

  // Tap-to-seek: press a word → seek audio to that word's start time
  const handleWordPress = useCallback(
    (wordIndex: number) => {
      const word = sync.words[wordIndex];
      if (!word) return;
      player.seekTo(word.start);
      if (!status.playing) {
        player.play();
      }
    },
    [sync.words, player, status.playing],
  );

  const handleRateChange = useCallback(() => {
    const newRate = nextRate(rate);
    setRate(newRate);
    savePlaybackRate(newRate, accountId);
    if (status.isLoaded) {
      player.setPlaybackRate(newRate);
    }
  }, [rate, player, status.isLoaded, accountId]);

  if (uploaded && (accessDenied || (error && !manifest))) {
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
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24 }}>
          <Text style={{ color: colors.textSecondary, fontSize: 16 }}>{error}</Text>
        </View>
      ) : chapterData ? (
        <ReadingPane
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

      {/* Audio player bar */}
      <AudioPlayerBar
        playing={status.playing}
        currentTime={status.currentTime}
        duration={status.duration}
        playbackRate={rate}
        isLoaded={status.isLoaded}
        onPlayPause={handlePlayPause}
        onSeek={handleSeek}
        onPrev={() => goToChapter(currentChapter - 1)}
        onNext={() => goToChapter(currentChapter + 1)}
        onRateChange={handleRateChange}
        canPrev={currentChapter > 1}
        canNext={currentChapter < totalChapters}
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
