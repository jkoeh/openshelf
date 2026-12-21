import { type ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { hasSameOriginApi } from "../constants/config";
import { ApiError, type SessionAccess, fetchSession, signInWithGoogle, signOutAccount } from "../lib/api";
import type { OpenShelfSession } from "../types";

type AccountContext = {
	user: OpenShelfSession["user"];
	checking: boolean;
	session: SessionAccess | null;
	adminSession: SessionAccess | null;
	logoutPending: boolean;
	refreshSession: () => Promise<OpenShelfSession>;
	signIn: (credential: string, challenge: SessionAccess) => Promise<OpenShelfSession>;
	signOut: () => Promise<void>;
	invalidateSession: () => void;
};

const OwnerContext = createContext<AccountContext | null>(null);
const SESSION_EVENT = "openshelf-session-changed";

export function OwnerProvider({ children }: { children: ReactNode }) {
	const [account, setAccount] = useState<OpenShelfSession | null>(null);
	const [checking, setChecking] = useState(true);
	const [logoutPending, setLogoutPending] = useState(false);
	const accountRef = useRef<OpenShelfSession | null>(null);
	const request = useRef<{ controller: AbortController; promise: Promise<OpenShelfSession> } | null>(null);
	const changing = useRef(false);
	const pendingLogout = useRef<(SessionAccess & { userId: string }) | null>(null);
	const channel = useRef<BroadcastChannel | null>(null);

	const apply = useCallback((next: OpenShelfSession | null) => {
		accountRef.current = next;
		setAccount(next);
	}, []);

	const read = useCallback((blocking = false) => {
		if (blocking) setChecking(true);
		if (request.current) return request.current.promise;
		const controller = new AbortController();
		const promise = fetchSession(controller.signal)
			.then((next) => {
				controller.signal.throwIfAborted();
				if (!changing.current && !pendingLogout.current) apply(next);
				return next;
			})
			.catch((error: unknown) => {
				if (blocking && !controller.signal.aborted) apply(null);
				throw error;
			})
			.finally(() => {
				if (request.current?.controller === controller) {
					request.current = null;
					setChecking(false);
				}
			});
		request.current = { controller, promise };
		return promise;
	}, [apply]);

	const abortRead = useCallback(() => {
		request.current?.controller.abort();
		request.current = null;
	}, []);

	const refreshSession = useCallback(() => read(), [read]);
	const invalidateSession = useCallback(() => {
		if (changing.current || pendingLogout.current) return;
		abortRead();
		apply(null);
		void read(true).catch(() => {});
	}, [abortRead, apply, read]);

	const notify = useCallback(() => {
		if (channel.current) {
			channel.current.postMessage(null);
			return;
		}
		try {
			window.localStorage.setItem(SESSION_EVENT, "changed");
			window.localStorage.removeItem(SESSION_EVENT);
		} catch {
			// A tab still rechecks on visibility when browser storage is blocked.
		}
	}, []);

	const signIn = useCallback(async (credential: string, challenge: SessionAccess) => {
		if (changing.current || pendingLogout.current) throw new Error("An account change is already in progress.");
		changing.current = true;
		abortRead();
		try {
			const next = await signInWithGoogle(credential, challenge);
			apply(next);
			notify();
			return next;
		} finally {
			changing.current = false;
			setChecking(false);
		}
	}, [abortRead, apply, notify]);

	const signOut = useCallback(async () => {
		if (changing.current) return;
		const current = accountRef.current;
		const previous = pendingLogout.current ?? (current?.user ? { csrf: current.csrf, userId: current.user.id } : null);
		if (!previous) return;
		changing.current = true;
		pendingLogout.current = previous;
		setLogoutPending(true);
		abortRead();
		apply(null);
		try {
			let next: OpenShelfSession;
			try {
				next = await signOutAccount(previous);
			} catch (error) {
				if (!(error instanceof ApiError && (error.status === 401 || error.status === 403))) throw error;
				const latest = await fetchSession();
				next = latest.user?.id === previous.userId ? await signOutAccount(latest) : latest;
			}
			pendingLogout.current = null;
			setLogoutPending(false);
			apply(next);
			notify();
		} finally {
			changing.current = false;
			setChecking(false);
		}
	}, [abortRead, apply, notify]);

	useEffect(() => {
		if (!hasSameOriginApi()) {
			setChecking(false);
			return;
		}
		void read(true).catch(() => {});
		const recheck = () => {
			if (!changing.current && !pendingLogout.current) void read(true).catch(() => {});
		};
		const onVisible = () => {
			if (document.visibilityState === "visible" && accountRef.current?.user) recheck();
		};
		const onPageShow = (event: PageTransitionEvent) => {
			if (event.persisted) invalidateSession();
		};
		const onStorage = (event: StorageEvent) => {
			if (event.key === SESSION_EVENT && event.newValue) invalidateSession();
		};
		if (typeof BroadcastChannel !== "undefined") {
			channel.current = new BroadcastChannel(SESSION_EVENT);
			channel.current.addEventListener("message", invalidateSession);
		}
		document.addEventListener("visibilitychange", onVisible);
		window.addEventListener("pageshow", onPageShow);
		window.addEventListener("focus", onVisible);
		window.addEventListener("storage", onStorage);
		return () => {
			abortRead();
			channel.current?.close();
			channel.current = null;
			document.removeEventListener("visibilitychange", onVisible);
			window.removeEventListener("pageshow", onPageShow);
			window.removeEventListener("focus", onVisible);
			window.removeEventListener("storage", onStorage);
		};
	}, [abortRead, invalidateSession, read]);

	const expiresAt = account?.expires_at;
	useEffect(() => {
		if (expiresAt === undefined) return;
		const timeout = setTimeout(invalidateSession, Math.max(0, expiresAt - Date.now()));
		return () => clearTimeout(timeout);
	}, [expiresAt, invalidateSession]);

	const csrf = account?.user ? account.csrf : null;
	const session = useMemo(() => csrf ? { csrf } : null, [csrf]);
	return (
		<OwnerContext.Provider value={{
			user: account?.user ?? null,
			checking,
			session,
			adminSession: account?.user?.admin ? session : null,
			logoutPending,
			refreshSession,
			signIn,
			signOut,
			invalidateSession,
		}}>
			{children}
		</OwnerContext.Provider>
	);
}

export function useOwner() {
	const context = useContext(OwnerContext);
	if (!context) throw new Error("Account state requires OwnerProvider.");
	return context;
}
