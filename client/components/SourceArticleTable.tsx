import { type ReactNode, useId } from "react";
import { Platform, ScrollView, Text, View } from "react-native";
import { useTheme } from "../hooks/useTheme";
import type { SourceTable } from "../lib/source-epub";

const COLUMN_WIDTH = 144;

export default function SourceArticleTable({
	table,
	chinese,
	fontFamily,
	label,
	renderNote,
}: {
	table: SourceTable;
	chinese: boolean;
	fontFamily?: string;
	label?: string;
	renderNote?: (paragraph: string, index: number) => ReactNode;
}) {
	const { colors } = useTheme();
	const noteId = useId();
	const web = Platform.OS === "web";
	const description = web ? { "aria-describedby": noteId } : {};
	const { columns, rows, note, headerless } = table;
	const visibleRows = headerless ? rows : [columns, ...rows];
	return (
		<View role="figure" style={{ marginBottom: 18 }}>
			<ScrollView
				horizontal
				nestedScrollEnabled
				role={web ? "region" : undefined}
				accessibilityLabel={chinese ? "表格捲動區" : "Table scroll area"}
				tabIndex={web ? 0 : undefined}
				contentContainerStyle={{ flexGrow: 1 }}
				style={{
					borderWidth: 1,
					borderColor: colors.separator,
					borderRadius: 8,
					marginBottom: 12,
				}}
			>
				<View
					role="table"
					accessibilityLabel={label ?? (chinese ? "文章表格" : "Article table")}
					{...description}
					style={{ flexGrow: 1, minWidth: columns.length * COLUMN_WIDTH }}
				>
					{visibleRows.map((row, rowIndex) => {
						const header = rowIndex === 0 && !headerless;
						return (
							<View
								key={rowIndex}
								role="row"
								style={{
									flexDirection: "row",
									backgroundColor: header ? colors.surface : colors.background,
									borderBottomWidth: rowIndex < visibleRows.length - 1 ? 1 : 0,
									borderColor: colors.separator,
								}}
							>
								{row.map((cell, columnIndex) => {
									const column = columns[columnIndex];
									const content = cell || (chinese ? "空白" : "Blank");
									return (
										<View
											key={columnIndex}
											role={header ? "columnheader" : "cell"}
											style={{
												flex: 1,
												minWidth: COLUMN_WIDTH,
												borderEndWidth: columnIndex < columns.length - 1 ? 1 : 0,
												borderColor: colors.separator,
												padding: 10,
											}}
										>
											<Text
												selectable
												accessibilityLabel={!web && !header ? (column ? `${column}: ${content}` : content) : undefined}
												style={{
													color: colors.text,
													fontFamily,
													fontSize: 16,
													fontWeight: header ? "600" : "400",
													lineHeight: 24,
												}}
											>
												{cell}
											</Text>
										</View>
									);
								})}
							</View>
						);
					})}
				</View>
			</ScrollView>
			<View nativeID={noteId}>
				{note.map(renderNote ?? ((paragraph, index) => (
					<Text
						key={index}
						selectable
						style={{
							color: colors.text,
							fontFamily,
							fontSize: 19,
							lineHeight: chinese ? 34 : 31,
							marginBottom: index < note.length - 1 ? 18 : 0,
						}}
					>
						{paragraph}
					</Text>
				)))}
			</View>
		</View>
	);
}
