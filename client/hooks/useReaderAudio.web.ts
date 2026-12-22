import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReaderAudioPlayer, ReaderAudioStatus } from "./useReaderAudio";

const emptyStatus: ReaderAudioStatus = {
	id: "",
	currentTime: 0,
	duration: 0,
	playing: false,
	isLoaded: false,
	didJustFinish: false,
	failed: false,
};

function setMediaAction(
	session: MediaSession,
	action: MediaSessionAction,
	handler: MediaSessionActionHandler | null,
) {
	try {
		session.setActionHandler(action, handler);
	} catch {
		// Some browsers only implement a subset of the media session actions.
	}
}

function setMediaPosition(session: MediaSession, position?: MediaPositionState) {
	try {
		session.setPositionState?.(position);
	} catch {
		// A browser can expose media controls without implementing position state.
	}
}

export function useReaderAudio(source: string | null) {
	const audio = useRef<HTMLAudioElement | null>(null);
	const mediaSession = useRef<MediaSession | null>(null);
	const generation = useRef(0);
	const [snapshot, setSnapshot] = useState<{ source: string; status: ReaderAudioStatus } | null>(null);

	const player = useMemo<ReaderAudioPlayer>(() => ({
		get currentTime() { return audio.current?.currentTime ?? 0; },
		play: () => audio.current?.play(),
		pause: () => audio.current?.pause(),
		async seekTo(seconds) {
			if (audio.current) audio.current.currentTime = seconds;
		},
		setPlaybackRate(rate) {
			if (audio.current) audio.current.playbackRate = rate;
		},
		setActiveForLockScreen(active, metadata) {
			if (!active || !metadata || !navigator.mediaSession || typeof MediaMetadata === "undefined") return;
			const session = navigator.mediaSession;
			mediaSession.current = session;
			session.metadata = new MediaMetadata({ title: metadata.title, artist: metadata.artist, album: metadata.albumTitle });
			session.playbackState = audio.current?.paused ? "paused" : "playing";
			setMediaAction(session, "play", () => { void audio.current?.play().catch(() => {}); });
			setMediaAction(session, "pause", () => audio.current?.pause());
			setMediaAction(session, "seekto", ({ seekTime }) => {
				if (audio.current && seekTime !== undefined) audio.current.currentTime = seekTime;
			});
			setMediaAction(session, "seekbackward", ({ seekOffset = 10 }) => {
				if (audio.current) audio.current.currentTime = Math.max(0, audio.current.currentTime - seekOffset);
			});
			setMediaAction(session, "seekforward", ({ seekOffset = 10 }) => {
				if (audio.current) audio.current.currentTime = Math.min(audio.current.duration, audio.current.currentTime + seekOffset);
			});
		},
		clearLockScreenControls() {
			const session = mediaSession.current;
			if (!session) return;
			mediaSession.current = null;
			setMediaAction(session, "play", null);
			setMediaAction(session, "pause", null);
			setMediaAction(session, "seekto", null);
			setMediaAction(session, "seekbackward", null);
			setMediaAction(session, "seekforward", null);
			session.playbackState = "none";
			session.metadata = null;
			setMediaPosition(session);
		},
		remove() {
			const element = audio.current;
			if (!element || !element.hasAttribute("src")) return;
			element.pause();
			element.removeAttribute("src");
			element.load();
		},
	}), []);

	useLayoutEffect(() => {
		const element = new Audio();
		element.crossOrigin = "anonymous";
		element.preload = "auto";
		audio.current = element;
		return () => {
			player.clearLockScreenControls();
			player.remove();
			audio.current = null;
		};
	}, [player]);

	useLayoutEffect(() => {
		const element = audio.current;
		setSnapshot(null);
		if (!element || !source) return;
		const url = new URL(source, document.baseURI).href;
		const id = String(++generation.current);
		const publish = () => {
			if (element.src !== url || (element.currentSrc && element.currentSrc !== url)) return;
			const playing = !element.paused && !element.ended;
			const duration = Number.isFinite(element.duration) ? element.duration : 0;
			const session = mediaSession.current;
			if (session) {
				session.playbackState = playing ? "playing" : "paused";
				if (duration > 0) {
					setMediaPosition(session, {
						duration,
						position: Math.min(Math.max(0, element.currentTime), duration),
						playbackRate: element.playbackRate,
					});
				}
			}
			setSnapshot({
				source,
				status: {
					id,
					currentTime: element.currentTime,
					duration,
					playing,
					isLoaded: element.readyState >= element.HAVE_CURRENT_DATA && !element.error,
					didJustFinish: element.ended,
					failed: element.error !== null,
				},
			});
		};
		const events = ["loadeddata", "canplay", "timeupdate", "play", "pause", "seeked", "ended", "error"];
		for (const event of events) element.addEventListener(event, publish);
		element.src = url;
		return () => {
			for (const event of events) element.removeEventListener(event, publish);
			player.remove();
		};
	}, [player, source]);

	return { player, status: snapshot?.source === source ? snapshot.status : emptyStatus };
}
