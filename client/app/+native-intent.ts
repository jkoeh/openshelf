export function redirectSystemPath({ path }: { path: string; initial: boolean }): string {
	return /^openshelf:\/\/expo-sharing\/?(?:[?#].*)?$/i.test(path) ? "/article-share" : path;
}
