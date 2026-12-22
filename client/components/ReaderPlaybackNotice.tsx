import { Pressable, Text, View } from "react-native";
import { useTheme } from "../hooks/useTheme";

export default function ReaderPlaybackNotice({
	message,
	onRetry,
	retryLabel = "Retry",
}: {
	message: string;
	onRetry?: () => void;
	retryLabel?: string;
}) {
	const { colors } = useTheme();
	return (
		<View style={{ alignItems: "center", paddingHorizontal: 24, paddingVertical: 12 }}>
			<Text accessibilityRole={onRetry ? "alert" : undefined} accessibilityLiveRegion="polite" style={{ color: colors.textSecondary, textAlign: "center" }}>
				{message}
			</Text>
			{onRetry ? (
				<Pressable accessibilityRole="button" onPress={onRetry} style={{ padding: 12 }}>
					<Text style={{ color: colors.primary, fontWeight: "600" }}>{retryLabel}</Text>
				</Pressable>
			) : null}
		</View>
	);
}
