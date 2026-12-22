import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import ReaderPage from "../../app/read/[author]/[title]";
import { OwnerProvider } from "../../hooks/useOwner";
import { type ReaderScenario, chapters, installReaderFixture } from "./reader-fixtures";

let fixture: ReturnType<typeof installReaderFixture>;

const meta = {
	title: "Reader/Playback",
	component: ReaderPage,
	beforeEach: ({ parameters }) => {
		fixture = installReaderFixture(parameters.scenario ?? "cold-audio");
		return fixture.cleanup;
	},
	decorators: [
		(Story) => (
			<div style={{ display: "flex", flexDirection: "column", height: "100vh" }}>
				<OwnerProvider>
					<Story />
				</OwnerProvider>
			</div>
		),
	],
} satisfies Meta<typeof ReaderPage>;

export default meta;

type Story = StoryObj<typeof meta>;

const finishFirstChapter: NonNullable<Story["play"]> = async ({ canvas, userEvent }) => {
	await expect(await canvas.findByText(chapters[0])).toBeVisible();
	const play = canvas.getByRole("button", { name: "Play" });
	await waitFor(() => expect(play).toBeEnabled());
	await userEvent.click(play);
	await expect(await canvas.findByRole("button", { name: "Pause" })).toBeVisible();
	fixture.chapterAudio(1)?.finish();
};

export const ColdChapterHandoff: Story = {
	play: async (context) => {
		await finishFirstChapter(context);
		const { canvas } = context;
		await expect(await canvas.findByText(chapters[1])).toBeVisible();
		await expect(canvas.getByRole("button", { name: "Play" })).toBeDisabled();
		await waitFor(() => expect(fixture.chapterAudio(2)).toBeDefined());
		fixture.chapterAudio(2)?.ready();
		await expect(await canvas.findByRole("button", { name: "Pause" })).toBeVisible();
	},
};

export const RetryChapterRequest: Story = {
	parameters: { scenario: "chapter-failure" satisfies ReaderScenario },
	play: async (context) => {
		await finishFirstChapter(context);
		const { canvas, userEvent } = context;
		const retry = await canvas.findByRole("button", { name: "Retry chapter" }, { timeout: 5_000 });
		await expect(fixture.sectionRequests).toEqual([1, 2, 2, 2]);
		fixture.allowSecondChapter();
		await userEvent.click(retry);
		await expect(await canvas.findByText(chapters[1])).toBeVisible();
		await waitFor(() => expect(fixture.chapterAudio(2)).toBeDefined());
		fixture.chapterAudio(2)?.ready();
		await expect(await canvas.findByRole("button", { name: "Pause" })).toBeVisible();
	},
};

export const RetryChapterAudio: Story = {
	parameters: { scenario: "audio-failure" satisfies ReaderScenario },
	play: async (context) => {
		await finishFirstChapter(context);
		const { canvas, userEvent } = context;
		const retry = await canvas.findByRole("button", { name: "Retry audio" }, { timeout: 5_000 });
		await expect(canvas.getByText(chapters[1])).toBeVisible();
		await expect(new Set(fixture.secondAudioRequests).size).toBe(3);
		fixture.allowSecondAudio();
		await userEvent.click(retry);
		await waitFor(() => expect(fixture.chapterAudio(2)).toBeDefined());
		fixture.chapterAudio(2)?.ready();
		await expect(await canvas.findByRole("button", { name: "Pause" })).toBeVisible();
	},
};

export const BrowserBlocksAutoplay: Story = {
	parameters: { scenario: "blocked-autoplay" satisfies ReaderScenario },
	play: async (context) => {
		await finishFirstChapter(context);
		const { canvas, userEvent } = context;
		await expect(await canvas.findByText(chapters[1])).toBeVisible();
		await waitFor(() => expect(fixture.chapterAudio(2)).toBeDefined());
		fixture.chapterAudio(2)?.ready();
		await expect(await canvas.findByText("Press Play to continue listening.")).toBeVisible();
		await userEvent.click(canvas.getByRole("button", { name: "Play" }));
		await expect(await canvas.findByRole("button", { name: "Pause" })).toBeVisible();
	},
};
