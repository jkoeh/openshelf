const status = document.getElementById("status");
const copy = document.getElementById("copy");
let capture = null;

async function captureTab() {
	try {
		const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
		const [injection] = await chrome.scripting.executeScript({
			target: { tabId: tab.id },
			files: ["capture.js"],
		});
		capture = injection?.result;
		if (capture?.payload) {
			status.textContent = capture.skippedTables
				? "Capture ready. Add tables with merged cells or unclear headers manually."
				: "Capture ready to copy.";
			copy.disabled = false;
		} else {
			status.textContent =
				capture?.error || "Select the article and try again, or paste plain text.";
		}
	} catch {
		status.textContent = "This tab could not be captured. Copy the visible text manually.";
	}
}

copy.addEventListener("click", async () => {
	if (!capture?.payload) return;
	try {
		await navigator.clipboard.writeText(capture.payload);
		status.textContent = capture.skippedTables
			? "Capture copied. Add tables with merged cells or unclear headers manually."
			: "Capture copied. Paste it into OpenShelf to review.";
		capture = null;
		copy.disabled = true;
	} catch {
		status.textContent = "Clipboard access was blocked. Copy the visible text manually.";
	}
});

void captureTab();
