import { memo, useMemo } from "react";
import { type LayoutChangeEvent, Platform, Text, type TextStyle, View } from "react-native";
import { useTheme } from "../hooks/useTheme";
import type { SourceBlockTiming, SourceWordRange } from "../lib/source-document-timing";
import type { SourceDocumentBlock, SourceDocumentSection, SourceRun } from "../lib/source-epub";
import SourceArticleTable from "./SourceArticleTable";

type TimedRun = SourceRun & { wordIndex?: number };

function timedRuns(runs: SourceRun[], ranges: SourceWordRange[]): TimedRun[] {
	const output: TimedRun[] = [];
	let start = 0;
	let nextRange = 0;
	for (const run of runs) {
		const end = start + run.text.length;
		let cursor = start;
		for (let index = nextRange; index < ranges.length && ranges[index].start < end; index++) {
			const range = ranges[index];
			const wordStart = Math.max(start, range.start);
			const wordEnd = Math.min(end, range.end);
			if (cursor < wordStart) {
				output.push({ ...run, text: run.text.slice(cursor - start, wordStart - start) });
			}
			output.push({
				...run,
				text: run.text.slice(wordStart - start, wordEnd - start),
				wordIndex: range.wordIndex,
			});
			cursor = wordEnd;
			if (range.end <= end) nextRange = index + 1;
		}
		if (cursor < end) output.push({ ...run, text: run.text.slice(cursor - start) });
		start = end;
	}
	return output;
}

function DocumentLine({
	runs,
	ranges,
	style,
	level,
	activeWordIndex,
	onWordPress,
	onPress,
}: {
	runs: SourceRun[];
	ranges?: SourceWordRange[];
	style: TextStyle;
	level?: number;
	activeWordIndex?: number;
	onWordPress?: (index: number) => void;
	onPress?: () => void;
}) {
	const { colors, theme } = useTheme();
	const parts = useMemo<TimedRun[]>(
		() => ranges?.length ? timedRuns(runs, ranges) : runs,
		[runs, ranges],
	);
	const headingLevel = Platform.OS === "web" && level ? { "aria-level": level } : {};
	const sourceHighlight = theme === "dark" ? "#634C1E" : "#F7E7A5";
	return (
		<Text
			selectable
			accessibilityRole={level ? "header" : undefined}
			{...headingLevel}
			onPress={onPress}
			style={style}
		>
			{parts.map(({ text, bold, italic, highlight, wordIndex }, index) => {
				if (wordIndex === undefined && !bold && !italic && !highlight) return text;
				const active = wordIndex !== undefined && wordIndex === activeWordIndex;
				return (
					<Text
						key={index}
						onPress={
							wordIndex !== undefined && onWordPress ? () => onWordPress(wordIndex) : undefined
						}
						style={{
							fontWeight: bold ? "700" : undefined,
							fontStyle: italic ? "italic" : undefined,
							backgroundColor: active ? colors.highlight : highlight ? sourceHighlight : undefined,
							color: active && theme === "dark" ? "#241800" : undefined,
						}}
					>
						{text}
					</Text>
				);
			})}
		</Text>
	);
}

const DocumentBlock = memo(function DocumentBlock({
	block,
	timing,
	fontSize,
	chinese,
	fontFamily,
	activeWordIndex,
	headingActive,
	onHeadingPress,
	onWordPress,
	onChunkLayout,
}: {
	block: SourceDocumentBlock;
	timing?: SourceBlockTiming;
	fontSize: number;
	chinese: boolean;
	fontFamily?: string;
	activeWordIndex?: number;
	headingActive?: boolean;
	onHeadingPress?: () => void;
	onWordPress?: (index: number) => void;
	onChunkLayout?: (index: number, event: LayoutChangeEvent) => void;
}) {
	const { colors } = useTheme();
	const lineHeight = Math.round(fontSize * (chinese ? 1.8 : 1.65));
	const style: TextStyle = { color: colors.text, fontFamily, fontSize, lineHeight };
	const handleLayout = timing?.chunkIndexes.length && onChunkLayout
		? (event: LayoutChangeEvent) => timing.chunkIndexes.forEach((index) => onChunkLayout(index, event))
		: undefined;
	const line = (runs: SourceRun[], index: number, lineStyle: TextStyle, level?: number) => (
		<DocumentLine
			key={index}
			runs={runs}
			ranges={timing?.lines[index]}
			activeWordIndex={activeWordIndex}
			onWordPress={onWordPress}
			onPress={onHeadingPress}
			style={lineStyle}
			level={level}
		/>
	);
	if (block.kind === "pagebreak") {
		return (
			<View style={{
				borderTopWidth: 1,
				borderColor: colors.separator,
				paddingTop: 6,
				marginVertical: 18,
			}}>
				{block.label && <Text style={{ color: colors.text, fontSize: fontSize - 4 }}>{block.label}</Text>}
			</View>
		);
	}
	if (block.kind === "table") {
		return (
			<View onLayout={handleLayout}>
				<SourceArticleTable
					table={block.table}
					chinese={chinese}
					fontFamily={fontFamily}
					label={chinese ? "文件表格" : "Document table"}
					renderNote={(paragraph, index) => line([{ text: paragraph }], index, {
						...style,
						marginBottom: index < block.table.note.length - 1 ? 12 : 0,
					})}
				/>
			</View>
		);
	}
	if (block.kind === "list") {
		return (
			<View role="list" onLayout={handleLayout} style={{ marginBottom: 18, gap: 5 }}>
				{block.lines.map((runs, index) => (
					<View
						key={index}
						role="listitem"
						style={{ flexDirection: "row", gap: 9, paddingStart: 14 }}
					>
						<Text aria-hidden={!block.labels} style={style}>
							{block.labels ? `${block.labels[index]}.` : "•"}
						</Text>
						{line(runs, index, { ...style, flex: 1 })}
					</View>
				))}
			</View>
		);
	}
	const level = block.kind === "heading" ? block.level : undefined;
	const inset = block.kind === "quote" || block.kind === "sidebar";
	const small = block.kind === "caption" || block.kind === "footnote";
	const lineStyle: TextStyle = {
		...style,
		fontSize: level ? fontSize + Math.max(2, 8 - level * 2) : small ? fontSize - 2 : fontSize,
		fontWeight: level ? "600" : undefined,
		lineHeight: level ? lineHeight + 7 : lineHeight,
	};
	return (
		<View
			onLayout={handleLayout}
			role={block.kind === "sidebar" ? "complementary" : block.kind === "footnote" ? "note" : undefined}
			style={{
				marginBottom: 18,
				marginTop: level && level > 1 ? 8 : 0,
				paddingStart: inset ? 14 : 0,
				paddingVertical: block.kind === "sidebar" ? 8 : 0,
				borderStartWidth: inset ? 3 : 0,
				borderTopWidth: block.kind === "footnote" ? 1 : 0,
				borderColor: inset ? colors.primary : colors.separator,
				backgroundColor: headingActive ? colors.chunkTint : block.kind === "sidebar" ? colors.surface : undefined,
				gap: 8,
			}}
		>
			{block.lines.map((runs, index) => line(runs, index, lineStyle, level))}
		</View>
	);
});

export default function SourceDocument({
	section,
	fontSize,
	timing,
	activeWordIndex,
	headingActive,
	onHeadingPress,
	onWordPress,
	onChunkLayout,
}: {
	section: SourceDocumentSection;
	fontSize: number;
	timing?: SourceBlockTiming[];
	activeWordIndex?: number;
	headingActive?: boolean;
	onHeadingPress?: () => void;
	onWordPress?: (index: number) => void;
	onChunkLayout?: (index: number, event: LayoutChangeEvent) => void;
}) {
	const chinese = section.language === "zh";
	const webCjkFonts = '"Noto Serif CJK TC", "Noto Serif CJK SC", "Songti SC", SimSun, serif';
	const fontFamily = chinese ? (Platform.OS === "web" ? webCjkFonts : undefined) : "Georgia";
	const headingIndex = section.blocks.findIndex((block) => block.kind === "heading");
	const activeBlocks = useMemo(() =>
		timing?.map(({ lines }) => lines.some((line) =>
			line.some((range) => range.wordIndex === activeWordIndex),
		)), [timing, activeWordIndex]);
	return section.blocks.map((block, index) => (
		<DocumentBlock
			key={index}
			block={block}
			timing={timing?.[index]}
			fontSize={fontSize}
			chinese={chinese}
			fontFamily={fontFamily}
			activeWordIndex={activeBlocks?.[index] ? activeWordIndex : undefined}
			headingActive={index === headingIndex && headingActive}
			onHeadingPress={index === headingIndex ? onHeadingPress : undefined}
			onWordPress={onWordPress}
			onChunkLayout={onChunkLayout}
		/>
	));
}
