import type { Preview } from "@storybook/react-vite";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { ThemeProvider } from "../hooks/useTheme";
import { clearStorage } from "../tests/storybook/storage";

const preview: Preview = {
	parameters: { layout: "fullscreen" },
	beforeEach: () => clearStorage(),
	decorators: [
		(Story) => (
			<SafeAreaProvider
				initialMetrics={{
					insets: { top: 0, right: 0, bottom: 0, left: 0 },
					frame: { x: 0, y: 0, width: 1024, height: 768 },
				}}
			>
				<ThemeProvider>
					<Story />
				</ThemeProvider>
			</SafeAreaProvider>
		),
	],
};

export default preview;
