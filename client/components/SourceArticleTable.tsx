import { useId } from "react";
import { Platform, ScrollView, Text, View } from "react-native";
import { useTheme } from "../hooks/useTheme";
import type { SourceTable } from "../lib/source-epub";

const COLUMN_WIDTH = 144;

export default function SourceArticleTable({
	table,
	chinese,
	fontFamily,
}: {
	table: SourceTable;
	chinese: boolean;
	fontFamily?: string;
}) {
	const { colors } = useTheme();
	const noteId = useId();
	const web = Platform.OS === "web";
	const description = web ? { "aria-describedby": noteId } : {};
	const { columns, rows, note } = table;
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
					accessibilityLabel={chinese ? "文章表格" : "Article table"}
					{...description}
					style={{ flexGrow: 1, minWidth: columns.length * COLUMN_WIDTH }}
				>
					{[columns, ...rows].map((row, rowIndex) => (
						<View
							key={rowIndex}
							role="row"
							style={{
								flexDirection: "row",
								backgroundColor: rowIndex === 0 ? colors.surface : colors.background,
								borderBottomWidth: rowIndex < rows.length ? 1 : 0,
								borderColor: colors.separator,
							}}
						>
							{row.map((cell, columnIndex) => (
								<View
									key={columnIndex}
									role={rowIndex === 0 ? "columnheader" : "cell"}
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
										accessibilityLabel={
											!web && rowIndex > 0
												? `${columns[columnIndex]}: ${cell || (chinese ? "空白" : "Blank")}`
												: undefined
										}
										style={{
											color: colors.text,
											fontFamily,
											fontSize: 16,
											fontWeight: rowIndex === 0 ? "600" : "400",
											lineHeight: 24,
										}}
									>
										{cell}
									</Text>
								</View>
							))}
						</View>
					))}
				</View>
			</ScrollView>
			<View nativeID={noteId}>
				{note.map((paragraph, index) => (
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
				))}
			</View>
		</View>
	);
}
