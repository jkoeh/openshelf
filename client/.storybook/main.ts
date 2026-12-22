import { URL, fileURLToPath } from "node:url";
import type { StorybookConfig } from "@storybook/react-vite";
import { mergeConfig } from "vite";

const fixture = (name: string) =>
	fileURLToPath(new URL(`../tests/storybook/${name}`, import.meta.url));
const extensions = [
	".web.mjs",
	".web.js",
	".web.ts",
	".web.tsx",
	".mjs",
	".js",
	".mts",
	".ts",
	".jsx",
	".tsx",
	".css",
	".json",
];

const config: StorybookConfig = {
	stories: ["../tests/storybook/**/*.stories.tsx"],
	framework: {
		name: "@storybook/react-vite",
		options: {
			builder: { viteConfigPath: fileURLToPath(new URL("./vite.config.ts", import.meta.url)) },
		},
	},
	addons: ["@storybook/addon-vitest"],
	core: { disableTelemetry: true, disableWhatsNewNotifications: true },
	features: { docgenServer: false },
	typescript: { reactDocgen: false },
	viteFinal: (config) =>
		mergeConfig(config, {
			define: {
				"process.env.EXPO_PUBLIC_API_BASE": JSON.stringify("/__storybook/api"),
			},
			optimizeDeps: { rolldownOptions: { resolve: { extensions } } },
			resolve: {
				alias: [
					{ find: /^react-native$/, replacement: "react-native-web" },
					// The pinned Lucide entry point re-exports a missing provider.
					{ find: /^lucide-react-native$/, replacement: fixture("icons.ts") },
					{
						find: /^react-native-svg$/,
						replacement: "react-native-svg/lib/module/ReactNativeSVG.web.js",
					},
					{ find: /^react-native-mmkv$/, replacement: fixture("storage.ts") },
					{ find: /^expo-router$/, replacement: fixture("router.ts") },
					{ find: /^expo-audio$/, replacement: fixture("expo-audio.ts") },
				],
				extensions,
			},
		}),
};

export default config;
