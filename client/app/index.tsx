import { useCallback, useEffect, useRef, useState } from "react";
import {
	ActivityIndicator,
	FlatList,
	Platform,
	Pressable,
	Text,
	useWindowDimensions,
	View,
} from "react-native";
import BookCard from "../components/BookCard";
import AdminSignIn from "../components/AdminSignIn";
import OwnerDocuments, { type DocumentsPanel } from "../components/OwnerDocuments";
import SearchBar from "../components/SearchBar";
import SourceSuggestions from "../components/SourceSuggestions";
import { discoveryColors } from "../constants/discovery";
import { useTheme } from "../hooks/useTheme";
import { fetchCatalog } from "../lib/api";
import type { CatalogBook } from "../types";
import { useLocalSearchParams } from "expo-router";
import { useOwner } from "../hooks/useOwner";

const PAGE_SIZE = 20;

export default function CatalogPage() {
	const { colors, theme } = useTheme();
	const palette = discoveryColors(theme, colors);
	const { width } = useWindowDimensions();
	const [books, setBooks] = useState<CatalogBook[]>([]);
	const [query, setQuery] = useState("");
	const [browseChinese, setBrowseChinese] = useState(false);
	const [page, setPage] = useState(1);
	const [hasMore, setHasMore] = useState(true);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const { user, session, adminSession, invalidateSession } = useOwner();
	const [requestedPanel, setRequestedPanel] = useState<DocumentsPanel | null>(null);
	const [signInPrompt, setSignInPrompt] = useState(0);
	const panel = user && session
		? requestedPanel === "article" && !user.admin ? "library" : requestedPanel
		: null;
	const { refresh } = useLocalSearchParams<{ refresh?: string }>();
	const requestVersion = useRef(0);

	const loadBooks = useCallback(
		async (pageNum: number, search: string, append: boolean) => {
			const version = ++requestVersion.current;
			try {
				setLoading(true);
				setError(null);
				const data = await fetchCatalog(
					{
						q: search || undefined,
						page: pageNum,
						limit: PAGE_SIZE,
					},
					!!refresh,
				);
				if (version !== requestVersion.current) return;
				const newBooks = data.books ?? [];
				setBooks((prev) => (append ? [...prev, ...newBooks] : newBooks));
				setHasMore(newBooks.length === PAGE_SIZE);
			} catch (e) {
				if (version !== requestVersion.current) return;
				setError(e instanceof Error ? e.message : "Failed to load catalog");
			} finally {
				if (version === requestVersion.current) setLoading(false);
			}
		},
		[refresh],
	);

	useEffect(() => {
		if (panel) {
			++requestVersion.current;
			return;
		}
		if (browseChinese) {
			++requestVersion.current;
			setBooks([]);
			setHasMore(false);
			setLoading(false);
			setError(null);
			return;
		}
		const timeout = setTimeout(() => {
			setPage(1);
			loadBooks(1, query, false);
		}, 300);
		return () => clearTimeout(timeout);
	}, [query, loadBooks, browseChinese, panel]);

	const loadMore = () => {
		if (!panel && !loading && hasMore) {
			const next = page + 1;
			setPage(next);
			loadBooks(next, query, true);
		}
	};
	const openPanel = (next: DocumentsPanel | null) => {
		setRequestedPanel(next);
		if (next && !user) setSignInPrompt((current) => current + 1);
	};

	const contentWidth = Math.min(width - (width < 600 ? 36 : 72), 1040);

	return (
		<View style={{ flex: 1, backgroundColor: palette.background }}>
			<FlatList
				data={panel ? [] : books}
				keyExtractor={(item) => `${item.author_slug}/${item.title_slug}`}
				renderItem={({ item }) => <BookCard book={item} />}
				contentContainerStyle={{ width: contentWidth, alignSelf: "center", paddingBottom: 64 }}
				ListHeaderComponent={
					<View style={{ paddingTop: width < 600 ? 32 : 54 }}>
						<View
							style={{
								flexDirection: "row",
								justifyContent: "space-between",
								alignItems: "center",
								gap: 12,
							}}
						>
							<Text
								style={{ color: palette.text, fontSize: 24, fontWeight: "700", letterSpacing: -1 }}
							>
								OpenShelf
							</Text>
							<AdminSignIn prompt={signInPrompt} onCancel={() => { if (!user) setRequestedPanel(null); }} />
						</View>
						{Platform.OS === "web" && (
							<View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 12, gap: 8 }}>
								{([
									["Catalog", null],
									["My books", "library"],
									["Import document", "import"],
								] as const).map(([label, value]) => (
									<Pressable key={label} accessibilityRole="button" accessibilityState={{ selected: panel === value }} onPress={() => openPanel(value)} style={{
										minHeight: 44, justifyContent: "center", borderRadius: 8, paddingHorizontal: 10,
										backgroundColor: panel === value ? palette.primary : palette.card,
										borderColor: palette.border, borderWidth: 1,
									}}>
										<Text style={{ color: panel === value ? palette.primaryText : palette.primary, fontSize: 14, fontWeight: "600" }}>{label}</Text>
									</Pressable>
								))}
							</View>
						)}
						{panel && user ? (
							<OwnerDocuments key={user.id} mode={panel} onChangePanel={setRequestedPanel} />
						) : <>
						<Text
							accessibilityRole="header"
							style={{
								color: palette.text,
								fontFamily: "Georgia",
								fontWeight: "700",
								fontSize: width < 600 ? 34 : 58,
								lineHeight: width < 600 ? 42 : 66,
								letterSpacing: -1.6,
								marginTop: width < 600 ? 40 : 48,
							}}
						>
							Find your next listen
						</Text>
						<Text
							style={{
								color: palette.muted,
								fontSize: width < 600 ? 16 : 20,
								lineHeight: 25,
								marginTop: 8,
								marginBottom: 25,
							}}
						>
							Open a book now. Audio comes along as you read.
						</Text>
						<SearchBar value={query} onChangeText={setQuery} />
						<View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12, marginTop: 14 }}>
							{[
								["All books", false],
								["Browse Chinese books / 中文", true],
							].map(([label, chinese]) => (
								<Pressable
									key={String(label)}
									accessibilityRole="button"
									accessibilityState={{ selected: browseChinese === chinese }}
									onPress={() => {
										setBrowseChinese(Boolean(chinese));
										setQuery("");
									}}
									style={{
										paddingHorizontal: 14,
										paddingVertical: 12,
										borderRadius: 10,
										backgroundColor: browseChinese === chinese ? palette.primary : palette.card,
										borderWidth: 1,
										borderColor: palette.border,
									}}
								>
									<Text
										style={{
											color: browseChinese === chinese ? palette.primaryText : palette.text,
										}}
									>
										{String(label)}
									</Text>
								</Pressable>
							))}
						</View>
						<SourceSuggestions
							key={adminSession ? user?.id : "public"}
							query={query}
							browseChinese={browseChinese}
							adminSession={adminSession}
							onAdminExpired={invalidateSession}
						/>
						{books.length > 0 && (
							<Text
								accessibilityRole="header"
								style={{
									color: palette.text,
									fontFamily: "Georgia",
									fontSize: 27,
									fontWeight: "700",
									marginTop: 36,
									marginBottom: 8,
								}}
							>
								Ready to listen
							</Text>
						)}
						{error && (
							<View style={{ marginTop: 24 }}>
								<Text accessibilityRole="alert" style={{ color: palette.muted, marginBottom: 10 }}>
									Published books could not load: {error}
								</Text>
								<Pressable accessibilityRole="button" onPress={() => loadBooks(1, query, false)}>
									<Text style={{ color: palette.primary }}>Retry published books</Text>
								</Pressable>
							</View>
						)}
						</>}
					</View>
				}
				onEndReached={loadMore}
				onEndReachedThreshold={0.5}
				ListEmptyComponent={
					!panel && !browseChinese && !loading && !error && !query.trim() ? (
						<View style={{ alignItems: "center", paddingTop: 48 }}>
							<Text style={{ color: palette.muted, fontSize: 16 }}>
								No audiobooks published yet. Search for an edition to read now.
							</Text>
						</View>
					) : null
				}
				ListFooterComponent={
					!panel && loading ? (
						<ActivityIndicator style={{ paddingVertical: 20 }} color={palette.primary} />
					) : null
				}
			/>
		</View>
	);
}
