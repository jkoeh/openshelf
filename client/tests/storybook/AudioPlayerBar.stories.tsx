import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, fn } from "storybook/test";
import AudioPlayerBar from "../../components/AudioPlayerBar";

const meta = {
	title: "Reader/Audio Player Bar",
	component: AudioPlayerBar,
	args: {
		playing: false,
		currentTime: 16,
		duration: 60,
		playbackRate: 1,
		isLoaded: true,
		canPrev: false,
		canNext: true,
		onPlayPause: fn(),
		onSeek: fn(),
		onPrev: fn(),
		onNext: fn(),
		onRateChange: fn(),
	},
} satisfies Meta<typeof AudioPlayerBar>;

export default meta;

type Story = StoryObj<typeof meta>;

export const ReadyToPlay: Story = {
	render: function PlaybackControls(args) {
		const [playing, setPlaying] = useState(args.playing);
		return (
			<AudioPlayerBar
				{...args}
				playing={playing}
				onPlayPause={() => setPlaying((current) => !current)}
			/>
		);
	},
	play: async ({ canvas, userEvent }) => {
		await expect(canvas.getByRole("button", { name: "Previous section" })).toBeDisabled();
		await userEvent.click(canvas.getByRole("button", { name: "Play" }));
		await userEvent.click(canvas.getByRole("button", { name: "Pause" }));
		await expect(canvas.getByRole("button", { name: "Play" })).toBeEnabled();
	},
};
