import { type AudioMetadata, useAudioPlayer, useAudioPlayerStatus } from "expo-audio";
import { useEffect, useState } from "react";

export interface ReaderAudioPlayer {
	readonly currentTime: number;
	play(): void | Promise<void>;
	pause(): void;
	seekTo(seconds: number): Promise<void>;
	setPlaybackRate(rate: number): void;
	setActiveForLockScreen(active: boolean, metadata?: AudioMetadata): void;
	clearLockScreenControls(): void;
	remove(): void;
}

export interface ReaderAudioStatus {
	id: string;
	currentTime: number;
	duration: number;
	playing: boolean;
	isLoaded: boolean;
	didJustFinish: boolean;
	failed: boolean;
}

const emptyAudioStatus: ReaderAudioStatus = {
	id: "",
	currentTime: 0,
	duration: 0,
	playing: false,
	isLoaded: false,
	didJustFinish: false,
	failed: false,
};

export function useReaderAudio(source: string | null) {
	const player = useAudioPlayer(source, {
		updateInterval: 50,
	});
	const [finishedPlayer, setFinishedPlayer] = useState<string | null>(null);
	const status = useAudioPlayerStatus(player);
	useEffect(() => {
		const subscription = player.addListener("playbackStatusUpdate", (event) => {
			if (event.didJustFinish) setFinishedPlayer(player.id);
			else if (event.playing) setFinishedPlayer(null);
		});
		return () => subscription.remove();
	}, [player]);

	// Expo's event hook can still hold the previous player's final status.
	const current = status.id === player.id ? status : player.currentStatus;
	const controls: ReaderAudioPlayer = player;
	return {
		player: controls,
		status: source
			? {
				...current,
				didJustFinish: current.didJustFinish || finishedPlayer === player.id,
				failed: current.playbackState === "failed",
			}
			: emptyAudioStatus,
	};
}
