import { X } from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import {
	ActivityIndicator,
	Modal,
	Pressable,
	ScrollView,
	Text,
	View,
} from "react-native";
import { discoveryColors } from "../constants/discovery";
import { hasSameOriginApi } from "../constants/config";
import { useOwner } from "../hooks/useOwner";
import { useTheme } from "../hooks/useTheme";
import { ApiError } from "../lib/api";

type GoogleId = {
	initialize: (options: {
		client_id: string;
		nonce: string;
		auto_select: boolean;
		callback: (response: { credential?: string }) => void;
	}) => void;
	renderButton: (
		element: HTMLElement,
		options: { theme: string; size: string; text: string; width: number },
	) => void;
	disableAutoSelect: () => void;
};
declare global {
	interface Window {
		google?: { accounts?: { id?: GoogleId } };
	}
}

const clientId = process.env.EXPO_PUBLIC_GOOGLE_CLIENT_ID;
let scriptLoading: Promise<void> | null = null;

function loadGoogleScript(): Promise<void> {
	if (window.google?.accounts?.id) return Promise.resolve();
	if (scriptLoading) return scriptLoading;
	const loading = new Promise<void>((resolve, reject) => {
		const script = document.createElement("script");
		const timer = window.setTimeout(() => {
			script.remove();
			reject(new Error("Google sign-in timed out."));
		}, 10_000);
		script.src = "https://accounts.google.com/gsi/client";
		script.async = true;
		script.onload = () => {
			window.clearTimeout(timer);
			if (window.google?.accounts?.id) resolve();
			else {
				script.remove();
				reject(new Error("Google sign-in is unavailable."));
			}
		};
		script.onerror = () => {
			window.clearTimeout(timer);
			script.remove();
			reject(new Error("Google sign-in could not load."));
		};
		document.head.appendChild(script);
	});
	scriptLoading = loading.catch((error) => {
		scriptLoading = null;
		throw error;
	});
	return scriptLoading;
}

export default function AdminSignIn({ prompt = 0, onCancel }: { prompt?: number; onCancel?: () => void }) {
	const { user, logoutPending, refreshSession, signIn, signOut } = useOwner();
	const { colors, theme } = useTheme();
	const palette = discoveryColors(theme, colors);
	const [open, setOpen] = useState(false);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [loading, setLoading] = useState(false);
	const [attempt, setAttempt] = useState(0);
	const [buttonHost, setButtonHost] = useState<View | null>(null);
	const triggerRef = useRef<View>(null);
	const exchange = useRef(false);
	const sameOrigin = hasSameOriginApi();
	const openPrompt = useRef(prompt);

	useEffect(() => {
		if (prompt === openPrompt.current) return;
		openPrompt.current = prompt;
		setError("");
		setOpen(true);
	}, [prompt]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: Retry remounts the Google button with the current challenge.
	useEffect(() => {
		if (!open || user || logoutPending || !clientId || !buttonHost || !sameOrigin) return;
		let current = true;
		setLoading(true);
		setError("");
		const element = buttonHost as unknown as HTMLElement;
		element.replaceChildren();
		Promise.all([loadGoogleScript(), refreshSession()])
			.then(([, challenge]) => {
				if (!current || challenge.user) return;
				const google = window.google?.accounts?.id;
				if (!google || !challenge.nonce) throw new Error("Google sign-in is unavailable.");
				google.initialize({
					client_id: clientId,
					nonce: challenge.nonce,
					auto_select: false,
					callback: async ({ credential }) => {
						if (!current || exchange.current) return;
						if (!credential) {
							setError("Google did not return a sign-in credential. Please try again.");
							return;
						}
						exchange.current = true;
						setBusy(true);
						setError("");
						try {
							await signIn(credential, challenge);
							setOpen(false);
						} catch (reason) {
							if (current) {
								const status = reason instanceof ApiError ? reason.status : 0;
								const messages: Record<number, string> = {
									401: "Google could not verify this sign-in. Please try again.",
									403: "This sign-in request expired. Select Retry sign-in to continue.",
									429: "Too many sign-in attempts. Please wait a minute and try again.",
									503: "Sign-in is temporarily unavailable. Please try again later.",
								};
								setError(messages[status] ?? "Could not check your account. Check your connection and try again.");
							}
						} finally {
							exchange.current = false;
							setBusy(false);
						}
					},
				});
				google.renderButton(element, {
					theme: "outline",
					size: "large",
					text: "signin_with",
					width: Math.max(200, Math.min(320, element.clientWidth)),
				});
			})
			.catch(() => {
				if (current) setError("Google sign-in could not load. Check your connection and retry.");
			})
			.finally(() => {
				if (current) setLoading(false);
			});
		return () => { current = false; };
	}, [attempt, buttonHost, logoutPending, open, refreshSession, sameOrigin, signIn, user]);

	useEffect(() => {
		if (!open) return;
		const previous = document.body.style.overflow;
		document.body.style.overflow = "hidden";
		return () => { document.body.style.overflow = previous; };
	}, [open]);

	const close = () => {
		if (busy) return;
		setOpen(false);
		onCancel?.();
	};
	const doSignOut = async () => {
		setBusy(true);
		setError("");
		try {
			await signOut();
			window.google?.accounts?.id?.disableAutoSelect();
			setOpen(false);
		} catch {
			setError("Sign-out could not be confirmed. Check your connection and retry.");
		} finally {
			setBusy(false);
		}
	};
	const buttonStyle = { minHeight: 44, justifyContent: "center" } as const;
	const buttonText = { color: palette.primary, fontWeight: "600" } as const;
	return (
		<View style={{ flexShrink: 0 }}>
			<Pressable
				ref={triggerRef}
				accessibilityRole="button"
				onPress={() => { setError(""); setOpen(true); }}
				style={[buttonStyle, { paddingHorizontal: 8 }]}
			>
				<Text style={buttonText}>{user || logoutPending ? "Account" : "Sign in"}</Text>
			</Pressable>
			<Modal
				transparent
				visible={open}
				animationType="fade"
				onRequestClose={close}
				accessibilityLabel="OpenShelf account"
				onDismiss={() => (triggerRef.current as unknown as HTMLElement | null)?.focus()}
			>
				<View style={{ flex: 1, justifyContent: "center", alignItems: "center", padding: 20 }}>
					<Pressable
						accessible={false}
						onPress={close}
						testID="owner-modal-backdrop"
						style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: "rgba(16, 33, 62, 0.48)" }}
					/>
					<View testID="owner-modal-card" style={{ width: "100%", maxWidth: 420, maxHeight: "100%", backgroundColor: palette.card, borderRadius: 20, borderWidth: 1, borderColor: palette.border }}>
						<View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingLeft: 24, paddingRight: 12, paddingTop: 12 }}>
							<Text accessibilityRole="header" style={{ color: palette.text, fontSize: 22, fontWeight: "700" }}>
								{user || logoutPending ? "OpenShelf account" : "Sign in to OpenShelf"}
							</Text>
							<Pressable accessibilityRole="button" accessibilityLabel="Close account" onPress={close} disabled={busy} style={[buttonStyle, { alignItems: "center", width: 44 }]}>
								<X size={22} color={palette.muted} />
							</Pressable>
						</View>
						<ScrollView style={{ flexShrink: 1 }} contentContainerStyle={{ padding: 24, paddingTop: 12, gap: 12 }}>
							{user || logoutPending ? (
								<>
									{user && <Text style={{ color: palette.muted, lineHeight: 20 }}>Signed in as {user.email}.</Text>}
									{user?.admin && <Text style={{ color: palette.muted, lineHeight: 20 }}>Manage public jobs from search results and published books from their detail pages.</Text>}
									<Pressable accessibilityRole="button" onPress={() => void doSignOut()} disabled={busy} style={buttonStyle}>
										<Text style={buttonText}>{busy ? "Signing out…" : logoutPending ? "Retry sign-out" : "Sign out"}</Text>
									</Pressable>
								</>
							) : clientId && sameOrigin ? (
								<>
									<Text style={{ color: palette.muted, lineHeight: 20 }}>Sign in with Google to import a document or open My books.</Text>
									<View ref={setButtonHost} accessibilityLabel="Google sign-in button" style={{ minHeight: 44, alignItems: "center", pointerEvents: busy ? "none" : "auto" }} />
									{(loading || busy) && <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}><ActivityIndicator color={palette.primary} /><Text accessibilityLiveRegion="polite" style={{ color: palette.muted }}>{busy ? "Checking account." : "Loading Google sign-in."}</Text></View>}
								</>
							) : (
								<Text style={{ color: palette.muted, lineHeight: 22 }}>
									{sameOrigin ? "Google sign-in is unavailable on this site." : "Sign-in and document imports require the OpenShelf API on this site's address."}
								</Text>
							)}
							{!!error && <Text accessibilityRole="alert" style={{ color: palette.text }}>{error}</Text>}
							{!!error && !logoutPending && !busy && (
								<Pressable accessibilityRole="button" onPress={() => setAttempt((value) => value + 1)} style={buttonStyle}>
									<Text style={buttonText}>Retry sign-in</Text>
								</Pressable>
							)}
						</ScrollView>
					</View>
				</View>
			</Modal>
		</View>
	);
}
