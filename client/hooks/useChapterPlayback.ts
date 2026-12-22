import { useCallback, useEffect, useRef, useState } from "react";
import { READER_LOAD_TIMEOUT_MS, READER_RETRY_DELAYS_MS } from "../lib/reader-retry";
import { useReaderAudio } from "./useReaderAudio";

export function useChapterPlayback(
	source: string | null,
	rate: number,
	initialTime: number | undefined,
	initialAutoplay: boolean,
	mayAutoplay: () => boolean,
) {
	const [attempt, setAttempt] = useState({ number: 0, nonce: 0 });
	const [failure, setFailure] = useState<"audio" | "autoplay" | null>(null);
	const intent = useRef(false);
	const initial = useRef(true);
	const position = useRef(0);
	const wasPlaying = useRef(false);
	const startedSource = useRef<string | null>(null);
	const command = useRef(0);
	const chapterVersion = useRef(0);
	const playTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const requested = failure === "audio" || !source ? null :
		attempt.nonce ? `${source}&retry=${attempt.nonce}` : source;
	const { player, status } = useReaderAudio(requested);

	const cancelPlay = useCallback(() => {
		command.current += 1;
		clearTimeout(playTimer.current);
	}, []);
	useEffect(() => cancelPlay, [cancelPlay, requested]);

	const start = useCallback(() => {
		if (!requested) return;
		intent.current = true;
		setFailure(null);
		cancelPlay();
		const id = command.current;
		const rejected = (error: unknown) => {
			if (command.current !== id) return;
			cancelPlay();
			if (error instanceof Error && error.name === "NotAllowedError") {
				setFailure("autoplay");
			} else {
				position.current = Math.max(position.current, player.currentTime);
				setFailure("audio");
			}
		};
		try {
			const playing = player.play();
			if (playing) {
				playTimer.current = setTimeout(() => rejected(undefined), READER_LOAD_TIMEOUT_MS);
				void playing.then(() => {
					if (command.current === id) clearTimeout(playTimer.current);
				}, rejected);
			}
		} catch (error) {
			rejected(error);
		}
	}, [cancelPlay, player, requested]);

	const pause = useCallback(() => {
		cancelPlay();
		intent.current = false;
		if (requested) player.pause();
	}, [cancelPlay, player, requested]);

	const beginChapter = useCallback((play: boolean) => {
		chapterVersion.current += 1;
		pause();
		initial.current = false;
		intent.current = play;
		position.current = 0;
		wasPlaying.current = false;
		startedSource.current = null;
		setAttempt({ number: 0, nonce: 0 });
		setFailure(null);
	}, [pause]);

	const retryAudio = useCallback(() => {
		setAttempt(({ nonce }) => ({ number: 0, nonce: Math.max(Date.now(), nonce + 1) }));
		setFailure(null);
	}, []);
	const shouldContinue = useCallback(() => intent.current, []);

	useEffect(() => {
		if (requested && status.isLoaded) player.setPlaybackRate(rate);
	}, [player, rate, requested, status.isLoaded]);

	useEffect(() => {
		if (!requested) return;
		if (status.playing) intent.current = true;
		else if (wasPlaying.current && status.isLoaded && !status.didJustFinish && !status.failed) {
			intent.current = false;
		}
		wasPlaying.current = status.playing;
	}, [requested, status.didJustFinish, status.failed, status.isLoaded, status.playing]);

	useEffect(() => {
		if (!requested || !status.isLoaded || startedSource.current === requested) return;
		startedSource.current = requested;
		if (initial.current) {
			initial.current = false;
			position.current = initialTime && initialTime > 0 ? initialTime : 0;
			intent.current = initialAutoplay && mayAutoplay();
		}
		const id = command.current;
		const readyToPlay = () => {
			if (command.current === id && intent.current) start();
		};
		const seek = position.current;
		position.current = 0;
		if (seek > 0) {
			void player.seekTo(seek).then(readyToPlay, readyToPlay);
		} else {
			readyToPlay();
		}
	}, [requested, status.isLoaded, initialTime, initialAutoplay, mayAutoplay, player, start]);

	useEffect(() => {
		if (!requested) return;
		if (status.failed) {
			position.current = Math.max(position.current, status.currentTime);
			setFailure("audio");
			return;
		}
		if (status.isLoaded || failure) return;
		const version = chapterVersion.current;
		const timer = setTimeout(() => {
			if (chapterVersion.current !== version) return;
			position.current = Math.max(position.current, player.currentTime);
			setFailure("audio");
		}, READER_LOAD_TIMEOUT_MS);
		return () => clearTimeout(timer);
	}, [requested, failure, status.failed, status.isLoaded, status.currentTime, player]);

	useEffect(() => {
		if (!source || failure !== "audio" || attempt.number >= READER_RETRY_DELAYS_MS.length) return;
		const version = chapterVersion.current;
		const timer = setTimeout(() => {
			if (chapterVersion.current !== version) return;
			setAttempt(({ number, nonce }) => ({ number: number + 1, nonce: Math.max(Date.now(), nonce + 1) }));
			setFailure(null);
		}, READER_RETRY_DELAYS_MS[attempt.number]);
		return () => clearTimeout(timer);
	}, [attempt.number, failure, source]);

	return {
		player,
		status,
		start,
		pause,
		beginChapter,
		retryAudio,
		shouldContinue,
		audioExhausted: failure === "audio" && attempt.number >= READER_RETRY_DELAYS_MS.length,
		autoplayBlocked: failure === "autoplay",
		audioRetrying: (failure === "audio" || attempt.nonce > 0) && !status.isLoaded,
	};
}
