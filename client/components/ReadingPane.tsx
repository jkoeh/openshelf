import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import {
  type LayoutChangeEvent,
  Platform,
  ScrollView,
  Text,
  View,
} from "react-native";
import { useTheme } from "../hooks/useTheme";
import type { SourceBlockTiming } from "../lib/source-document-timing";
import type { SourceDocumentSection } from "../lib/source-epub";
import type { SectionHeading, WordEntry } from "../types";
import SourceDocument from "./SourceDocument";
import SyncedText from "./SyncedText";

interface ReadingPaneProps {
  heading: SectionHeading;
  chunks: string[];
  fontSize: number;
  words?: WordEntry[];
  activeWordIndex?: number;
  activeChunkIndex?: number;
  initialScroll?: number;
  playing?: boolean;
  onReadingScroll?: (fraction: number) => void;
  onWordPress?: (wordIndex: number) => void;
  formatted?: { section: SourceDocumentSection; timing: SourceBlockTiming[] };
}

function ChapterHeading({
  heading,
  fontSize,
  color,
  active,
  onPress,
}: {
  heading: SectionHeading;
  fontSize: number;
  color: string;
  active: boolean;
  onPress?: () => void;
}) {
  return (
    <View
      onTouchEnd={onPress}
      style={{
        alignItems: "center",
        marginBottom: 24,
        borderRadius: 6,
        padding: 8,
        backgroundColor: active ? "rgba(255, 213, 79, 0.35)" : "transparent",
      }}
    >
      {heading.display_label ? (
        <Text style={{ color, fontSize: fontSize + 4, fontWeight: "700", textAlign: "center" }}>
          {heading.display_label}
        </Text>
      ) : null}
      {heading.display_title ? (
        <Text
          style={{
            color,
            fontSize: fontSize + 2,
            fontWeight: "600",
            textAlign: "center",
            marginTop: heading.display_label ? 8 : 0,
          }}
        >
          {heading.display_title}
        </Text>
      ) : null}
    </View>
  );
}

const AUTO_SCROLL_RESUME_DELAY = 5000;

const ReadingPane = forwardRef<ScrollView, ReadingPaneProps>(
  (
    {
      heading,
      chunks,
      fontSize,
      words,
      activeWordIndex = -1,
      activeChunkIndex = -1,
      initialScroll = 0,
      playing = false,
      onReadingScroll,
      onWordPress,
      formatted,
    },
    ref,
  ) => {
    const { colors } = useTheme();
    const lineHeight = Math.round(fontSize * 1.7);
    const hasSyncData = words && words.length > 0;
    const headingWordIndex = words?.findIndex((word) => word.region === "heading") ?? -1;
    const headingActive = Boolean(
      activeWordIndex >= 0 && words?.[activeWordIndex]?.region === "heading",
    );
    const onHeadingPress = useCallback(
      () => onWordPress?.(headingWordIndex),
      [headingWordIndex, onWordPress],
    );
    const canSeekHeading = headingWordIndex >= 0 && onWordPress;

    const innerScrollRef = useRef<ScrollView>(null);
    const chunkPositions = useRef<Map<number, number>>(new Map());
    const [userScrolling, setUserScrolling] = useState(false);
    const resumeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const lastScrolledChunk = useRef(-1);
    const viewport = useRef(0);
    const height = useRef(0);
    const moved = useRef(false);
    const target = useRef<number | null>(null);
    const restore = () => {
      if (!initialScroll || moved.current || playing || !viewport.current) return;
      // The web player can change height after loading its media metadata.
      // Recalculate until the reader moves, including during a layout change.
      const node = Platform.OS === "web" ? innerScrollRef.current?.getScrollableNode() as HTMLElement : null;
      const range = node ? node.scrollHeight - node.clientHeight : height.current - viewport.current;
      if (range <= 0) return;
      target.current = initialScroll * range;
      lastScrolledChunk.current = activeChunkIndex;
      innerScrollRef.current?.scrollTo({ y: target.current, animated: false });
    };

    // Expose scrollTo via forwarded ref
    useImperativeHandle(ref, () => innerScrollRef.current as ScrollView);

    // Track chunk Y positions via onLayout
    const handleChunkLayout = useCallback((index: number, event: LayoutChangeEvent) => {
      chunkPositions.current.set(index, event.nativeEvent.layout.y);
    }, []);

    // Detect user-initiated scrolling
    const handleScrollBeginDrag = useCallback(() => {
      setUserScrolling(true);
      if (resumeTimer.current) {
        clearTimeout(resumeTimer.current);
      }
    }, []);

    const handleScrollEndDrag = useCallback(() => {
      resumeTimer.current = setTimeout(() => {
        setUserScrolling(false);
      }, AUTO_SCROLL_RESUME_DELAY);
    }, []);

    // Auto-scroll to active chunk when it changes
    useEffect(() => {
      if (
        userScrolling || (initialScroll > 0 && !playing) ||
        activeChunkIndex < 0 ||
        activeChunkIndex === lastScrolledChunk.current
      ) {
        return;
      }

      const y = chunkPositions.current.get(activeChunkIndex);
      if (y !== undefined) {
        lastScrolledChunk.current = activeChunkIndex;
        innerScrollRef.current?.scrollTo({ y: Math.max(0, y - 100), animated: true });
      }
    }, [activeChunkIndex, userScrolling, playing, initialScroll]);

    // Reset on chapter change (when chunks change)
    useEffect(() => {
      lastScrolledChunk.current = -1;
      chunkPositions.current.clear();
    }, [chunks]);

    // Cleanup timer
    useEffect(() => {
      return () => {
        if (resumeTimer.current) clearTimeout(resumeTimer.current);
      };
    }, []);

    return (
      <ScrollView
        ref={innerScrollRef}
        onLayout={(event) => {
          viewport.current = event.nativeEvent.layout.height;
          restore();
        }}
        onContentSizeChange={(_, contentHeight) => {
          height.current = contentHeight;
          restore();
        }}
        scrollEventThrottle={150}
        onScroll={({ nativeEvent }) => {
          const range = nativeEvent.contentSize.height - nativeEvent.layoutMeasurement.height;
          if (range <= 0) return;
          const fraction = Math.min(1, Math.max(0, nativeEvent.contentOffset.y / range));
          if (!moved.current && !playing && (target.current === null
            ? !fraction || initialScroll > 0
            : Math.abs(target.current - nativeEvent.contentOffset.y) < 1)) return;
          moved.current = true;
          onReadingScroll?.(fraction);
        }}
        onScrollBeginDrag={handleScrollBeginDrag}
        onScrollEndDrag={handleScrollEndDrag}
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 24,
          paddingBottom: 100,
          maxWidth: 680,
          width: "100%",
          alignSelf: "center",
        }}
      >
        {formatted ? (
          <SourceDocument
            section={formatted.section}
            timing={formatted.timing}
            fontSize={fontSize}
            activeWordIndex={activeWordIndex}
            headingActive={headingActive}
            onHeadingPress={canSeekHeading ? onHeadingPress : undefined}
            onWordPress={onWordPress}
            onChunkLayout={handleChunkLayout}
          />
        ) : (
          <>
            <ChapterHeading
              heading={heading}
              fontSize={fontSize}
              color={colors.text}
              active={headingActive}
              onPress={canSeekHeading ? onHeadingPress : undefined}
            />
            {hasSyncData ? (
              <SyncedText
                chunks={chunks}
                words={words}
                activeWordIndex={activeWordIndex}
                activeChunkIndex={activeChunkIndex}
                fontSize={fontSize}
                onWordPress={onWordPress}
                onChunkLayout={handleChunkLayout}
              />
            ) : chunks.map((chunk, idx) => (
              <View
                key={idx}
                style={{
                  marginBottom: 16,
                  borderRadius: 4,
                  paddingVertical: 2,
                  paddingHorizontal: 4,
                }}
              >
                <Text style={{ color: colors.text, fontSize, lineHeight }}>{chunk}</Text>
              </View>
            ))}
          </>
        )}
      </ScrollView>
    );
  },
);

ReadingPane.displayName = "ReadingPane";

export default ReadingPane;
