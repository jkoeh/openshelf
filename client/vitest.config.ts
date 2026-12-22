import { URL, fileURLToPath } from "node:url";
import { storybookTest } from "@storybook/addon-vitest/vitest-plugin";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

const channel = process.env.STORYBOOK_BROWSER_CHANNEL;

export default defineConfig({
	test: {
		projects: [
			{ test: { name: "unit", environment: "node" } },
			{
				plugins: [
					storybookTest({ configDir: fileURLToPath(new URL("./.storybook", import.meta.url)) }),
				],
				test: {
					name: "storybook",
					browser: {
						enabled: true,
						headless: true,
						provider: playwright(channel ? { launchOptions: { channel } } : {}),
						instances: [{ browser: "chromium" }],
					},
				},
			},
		],
	},
});
