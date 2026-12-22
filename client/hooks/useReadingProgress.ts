import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, Platform } from "react-native";
import {
	attachReadingProgress,
	READING_PROGRESS_INTERVAL_MS,
	type ReadingPosition,
	type ReadingProgressRecord,
} from "../lib/reading-progress";
import { useOwner } from "./useOwner";

export function useReadingProgress(
	key: string,
	accountId: string | null | undefined,
	mode: "reader" | "detail",
) {
	const { user, session } = useOwner();
	const scope = useMemo(() => ({ key, accountId, mode }), [key, accountId, mode]);
	const current = useRef({ scope, session });
	current.current = { scope, session: user?.id === accountId ? session : null };
	const connection = useRef<{
		scope: typeof scope;
		sync: ReturnType<typeof attachReadingProgress>["sync"];
		reader?: number;
		focused?: boolean;
		timer?: ReturnType<typeof setTimeout>;
	} | null>(null);
	const [snapshot, setSnapshot] = useState<{
		scope: typeof scope;
		progress: ReadingProgressRecord | null;
	} | null>(null);
	const initialized = useRef<typeof scope | null>(null);

	const flushCurrent = useCallback((keepalive = false) => {
		const active = connection.current;
		if (!active || active.scope !== scope || current.current.scope !== scope) return;
		clearTimeout(active.timer);
		active.timer = undefined;
		const access = current.current.session;
		if (access && (scope.mode === "detail" || active.reader !== undefined)) {
			void active.sync.flush(access, keepalive, active.reader);
		}
	}, [scope]);
	const flush = useCallback(() => flushCurrent(), [flushCurrent]);
	const save = useCallback((position: ReadingPosition, immediate = false) => {
		const active = connection.current;
		if (!active?.focused || active.reader === undefined || active.scope !== scope ||
			current.current.scope !== scope || !current.current.session) return;
		const changed = active.sync.save(position, active.reader);
		if (immediate) flushCurrent();
		else if (changed && active.timer === undefined) {
			active.timer = setTimeout(flushCurrent, READING_PROGRESS_INTERVAL_MS);
		}
	}, [flushCurrent, scope]);

	useEffect(() => {
		if (!scope.key || typeof scope.accountId !== "string") return;
		const { sync, release } = attachReadingProgress(scope.key, scope.accountId);
		const active = { scope, sync };
		connection.current = active;
		return () => {
			if (scope.mode === "reader") flushCurrent();
			clearTimeout(connection.current?.timer);
			connection.current = null;
			release();
		};
	}, [scope, flushCurrent]);

	useFocusEffect(useCallback(() => {
		const active = connection.current;
		if (!active || active.scope !== scope) return;
		active.focused = true;
		if (scope.mode === "reader") active.reader ??= active.sync.openReader();
		let refreshing = true;
		const refresh = async () => {
			if (current.current.scope !== scope) return;
			if (scope.mode === "reader" && initialized.current === scope) {
				flushCurrent();
				return;
			}
			const access = current.current.session;
			const progress = access ? await active.sync.load(access) : active.sync.progress;
			if (refreshing && current.current.scope === scope) {
				if (active.reader !== undefined) active.sync.finishOpening(active.reader);
				initialized.current = scope;
				setSnapshot({ scope, progress });
				flushCurrent();
			}
		};
		void refresh();
		const onPageHide = () => flushCurrent(true);
		const onOnline = () => { void refresh(); };
		const onVisibility = () => {
			if (document.visibilityState === "hidden") flushCurrent(true);
			else onOnline();
		};
		const web = Platform.OS === "web" && typeof window !== "undefined";
		const appState = web ? null : AppState.addEventListener("change", (next) => {
			if (next === "active") onOnline();
			else flushCurrent();
		});
		if (web) {
			window.addEventListener("pagehide", onPageHide);
			window.addEventListener("online", onOnline);
			document.addEventListener("visibilitychange", onVisibility);
		}
		return () => {
			refreshing = false;
			active.focused = false;
			appState?.remove();
			if (web) {
				window.removeEventListener("pagehide", onPageHide);
				window.removeEventListener("online", onOnline);
				document.removeEventListener("visibilitychange", onVisibility);
			}
			if (scope.mode === "reader") flushCurrent();
		};
	}, [scope, flushCurrent]));

	return {
		ready: !key || typeof accountId !== "string" || snapshot?.scope === scope,
		progress: snapshot?.scope === scope ? snapshot.progress : null,
		save,
		flush,
	};
}
