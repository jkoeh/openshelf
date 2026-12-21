import { setStringAsync } from "expo-clipboard";
import { useRouter } from "expo-router";
import { clearSharedPayloads, getSharedPayloads } from "expo-sharing";
import { useEffect, useState } from "react";
import { AppState, Linking, Pressable, ScrollView, Text, View } from "react-native";
import { CANONICAL_WEB_ORIGIN } from "../constants/config";
import { discoveryColors } from "../constants/discovery";
import { useTheme } from "../hooks/useTheme";
import { articleFromShare } from "../lib/article-capture";

export default function SharedArticle() {
	const router = useRouter();
	const { colors, theme } = useTheme();
	const palette = discoveryColors(theme, colors);
	const [share, setShare] = useState<ReturnType<typeof articleFromShare>>({ kind: "empty" });
	const [feedback, setFeedback] = useState("");

	useEffect(() => {
		const receive = () => {
			try {
				// Expo's resolved-payload methods can follow shared URLs. Only
				// read raw values and clear the extension's stored copy.
				const payloads = getSharedPayloads();
				if (!payloads.length) return;
				clearSharedPayloads();
				setShare(articleFromShare(payloads));
				setFeedback("");
			} catch {
				setFeedback("Could not read the share. Copy the visible article text from its source.");
			}
		};
		receive();
		const appState = AppState.addEventListener("change", (state) => {
			if (state === "active") receive();
		});
		const link = Linking.addEventListener("url", receive);
		return () => {
			appState.remove();
			link.remove();
		};
	}, []);

	const copy = async () => {
		if (share.kind !== "text") return;
		try {
			if (!(await setStringAsync(share.text))) throw new Error("Clipboard unavailable");
			setFeedback("Copied. Sign in on the web and paste into Import article.");
		} catch {
			setFeedback("Could not copy the text. Try again or copy it from the article.");
		}
	};
	const openWeb = () => {
		void Linking.openURL(CANONICAL_WEB_ORIGIN).catch(() => {
			setFeedback("Could not open the browser. Visit openshelf.johannkoeh.io to sign in.");
		});
	};
	const description = {
		text: "Copy the shared text, then sign in on OpenShelf web and paste it into My books → Import article. Other apps or devices may be able to read your clipboard.",
		url: "This share contains only a link. Return to the article, select its text and share it again, or copy it and paste into My books → Import article on OpenShelf web.",
		unsupported:
			"Share selected article text or an OpenShelf capture as plain text. Files and oversized shares cannot be imported here.",
		empty:
			"Select and share article text from another app, or paste the text into My books → Import article on OpenShelf web.",
	}[share.kind];
	const buttonStyle = {
		minHeight: 44,
		justifyContent: "center",
		paddingHorizontal: 14,
		borderRadius: 8,
		borderWidth: 1,
		borderColor: palette.border,
	} as const;

	return (
		<ScrollView contentContainerStyle={{ padding: 24, paddingTop: 72, gap: 16, maxWidth: 600 }}>
			<Text
				accessibilityRole="header"
				style={{ color: palette.text, fontSize: 28, fontWeight: "700" }}
			>
				Import a shared article
			</Text>
			<Text style={{ color: palette.text, fontSize: 16, lineHeight: 24 }}>{description}</Text>
			<View style={{ gap: 10, alignItems: "flex-start" }}>
				{share.kind === "text" && (
					<Pressable
						accessibilityRole="button"
						onPress={() => void copy()}
						style={{ ...buttonStyle, backgroundColor: palette.primary }}
					>
						<Text style={{ color: palette.primaryText, fontWeight: "600" }}>Copy shared text</Text>
					</Pressable>
				)}
				<Pressable accessibilityRole="button" onPress={openWeb} style={buttonStyle}>
					<Text style={{ color: palette.primary, fontWeight: "600" }}>Open OpenShelf web</Text>
				</Pressable>
				<Pressable
					accessibilityRole="button"
					onPress={() => {
						setShare({ kind: "empty" });
						router.replace("/");
					}}
					style={buttonStyle}
				>
					<Text style={{ color: palette.primary, fontWeight: "600" }}>Return to catalog</Text>
				</Pressable>
			</View>
			{!!feedback && (
				<Text accessibilityLiveRegion="polite" style={{ color: palette.text }}>
					{feedback}
				</Text>
			)}
		</ScrollView>
	);
}
