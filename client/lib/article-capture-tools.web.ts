const captureDirectory = "/article-capture";
const captureScript = "capture.js";

async function loadAsset(name: string): Promise<string> {
	const response = await fetch(`${captureDirectory}/${name}`, {
		credentials: "same-origin",
		redirect: "error",
	});
	if (!response.ok) throw new Error("Capture tools are unavailable. Paste the article text.");
	return response.text();
}

export function loadCaptureScript(): Promise<string> {
	return loadAsset(captureScript);
}

export function bookmarkletUrl(script: string): string {
	// This string is made from our own same-origin static asset. The source page
	// runs the embedded walker and uses the clipboard as the only handoff.
	const code = `void (async () => {
		const result = ${script};
		if (result.error) {
			alert(result.error);
			return;
		}
		try {
			await navigator.clipboard.writeText(result.payload);
			alert(result.skippedTables
				? "Capture copied. Add tables with merged cells or unclear headers manually in OpenShelf."
				: "Capture copied. Paste it into My books → Import article to review. Other apps may be able to read the clipboard.");
		} catch {
			alert("Clipboard access was blocked. Copy the visible article text manually and paste it into OpenShelf.");
		}
	})()`;
	return `javascript:${encodeURIComponent(code)}`;
}

export async function downloadCaptureExtension(script: string): Promise<void> {
	const { strToU8, zipSync } = await import("fflate");
	const files = ["manifest.json", "popup.html", "popup.js"];
	const entries = await Promise.all(
		files.map(async (name) => [name, strToU8(await loadAsset(name))]),
	);
	const archive = zipSync({ ...Object.fromEntries(entries), [captureScript]: strToU8(script) });
	const url = URL.createObjectURL(new Blob([new Uint8Array(archive)], { type: "application/zip" }));
	const link = document.createElement("a");
	link.href = url;
	link.download = "openshelf-article-capture.zip";
	link.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}
