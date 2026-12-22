import { useIsFocused } from "expo-router";
import { useCallback, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import { useOwner } from "./useOwner";

export function useUploadedBookGate(uploaded: boolean) {
	const focused = useIsFocused();
	const { checking, logoutPending, user } = useOwner();
	const subscribe = useCallback(
		(update: () => void) => {
			if (!uploaded || Platform.OS !== "web" || typeof window === "undefined") {
				return () => {};
			}
			const hide = () => {
				pageActive = false;
				update();
			};
			const show = () => {
				pageActive = true;
				update();
			};
			window.addEventListener("pagehide", hide);
			window.addEventListener("pageshow", show);
			return () => {
				window.removeEventListener("pagehide", hide);
				window.removeEventListener("pageshow", show);
			};
		},
		[uploaded],
	);
	const active = useSyncExternalStore(subscribe, getPageActive, getServerPageActive);
	return {
		identityReady: !checking || user !== null,
		ready: !uploaded || (focused && active && !checking && !logoutPending),
		accountId: user?.id ?? null,
	};
}

let pageActive = true;
const getPageActive = () => pageActive;
const getServerPageActive = () => true;
