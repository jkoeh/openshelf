import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath, URL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import type { TestProject } from "vitest/node";

declare module "vitest" {
	interface ProvidedContext {
		readerBaseUrl: string;
	}
}

async function availablePort(): Promise<number> {
	const listener = createServer();
	return new Promise((resolve, reject) => {
		listener.once("error", reject);
		listener.listen(0, "localhost", () => {
			const address = listener.address();
			listener.close((error) => {
				if (error || !address || typeof address === "string") {
					reject(error ?? new Error("Could not allocate an Expo test port"));
				} else {
					resolve(address.port);
				}
			});
		});
	});
}

export default async function setup(project: TestProject) {
	const port = await availablePort();
	const readerBaseUrl = `http://localhost:${port}`;
	const client = fileURLToPath(new URL("../../", import.meta.url));
	const expo = spawn(process.execPath, [
		"node_modules/expo/bin/cli", "start", "--localhost", "--max-workers", "2", "--port", String(port),
	], {
		cwd: client,
		env: {
			...process.env,
			CI: "1",
			NODE_ENV: "development",
			EXPO_OFFLINE: "1",
			EXPO_NO_DOTENV: "1",
			EXPO_NO_TELEMETRY: "1",
			EXPO_PUBLIC_API_BASE: "/api/v1",
			EXPO_PUBLIC_GOOGLE_CLIENT_ID: "",
		},
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	let logs = "";
	let spawnError: Error | undefined;
	expo.on("error", (error) => { spawnError = error; });
	for (const stream of [expo.stdout, expo.stderr]) {
		stream.on("data", (chunk: Buffer) => { logs = `${logs}${chunk}`.slice(-20_000); });
	}
	const stop = async () => {
		if (!expo.pid || expo.exitCode !== null || expo.signalCode !== null) return;
		const exited = new Promise<void>((resolve) => expo.once("exit", () => resolve()));
		expo.kill();
		await exited;
	};

	try {
		const deadline = Date.now() + 120_000;
		while (Date.now() < deadline && !spawnError && expo.exitCode === null) {
			const status = await fetch(`${readerBaseUrl}/status`, {
				signal: AbortSignal.timeout(2000),
			}).then((response) => response.text()).catch(() => "");
			if (status.includes("packager-status:running")) {
				const html = await fetch(readerBaseUrl, { signal: AbortSignal.timeout(5000) });
				const entry = /src="([^"]+\.bundle[^" ]*)"/.exec(await html.text())?.[1];
				if (!entry) throw new Error(`Expo web bundle entry missing.\n${logs}`);
				const bundle = await fetch(new URL(entry.replaceAll("&amp;", "&"), readerBaseUrl).href, {
					signal: AbortSignal.timeout(120_000),
				});
				if (!bundle.ok) {
					const body = await bundle.text();
					throw new Error(`Expo web bundle failed (${bundle.status}).\n${body.slice(0, 3000)}\n${logs}`);
				}
				await bundle.arrayBuffer();
				project.provide("readerBaseUrl", readerBaseUrl);
				return stop;
			}
			await sleep(200);
		}
		throw new Error(`Expo reader test server failed to start. ${spawnError ?? ""}\n${logs}`);
	} catch (error) {
		await stop();
		throw error;
	}
}
