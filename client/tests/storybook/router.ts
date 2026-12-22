import { type EffectCallback, useEffect } from "react";

const params = { author: "sample-author", title: "sample-book" };
const router = { back() {} };

export const useLocalSearchParams = () => params;
export const useIsFocused = () => true;
export const useRouter = () => router;
export const useFocusEffect = (effect: EffectCallback) => useEffect(() => effect(), [effect]);
