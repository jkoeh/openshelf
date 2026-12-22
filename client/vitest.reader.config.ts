import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		include: ["tests/reader/**/*.e2e.ts"],
		globalSetup: ["./tests/reader/metro.ts"],
		testTimeout: 45_000,
		hookTimeout: 120_000,
		fileParallelism: false,
	},
});
