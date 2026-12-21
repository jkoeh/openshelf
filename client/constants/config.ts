export const CANONICAL_WEB_ORIGIN = "https://openshelf.johannkoeh.io";

export const API_BASE =
  process.env.EXPO_PUBLIC_API_BASE ??
  (process.env.EXPO_OS === "web" || typeof document !== "undefined"
    ? "/api/v1"
    : "http://localhost:8787/api/v1");

export function hasSameOriginApi(): boolean {
  if (typeof document === "undefined") return false;
  try {
    return new URL(API_BASE, document.location.href).origin === document.location.origin;
  } catch {
    return false;
  }
}

export function productionPagesRedirect(href: string, base = API_BASE): string | null {
  const url = new URL(href);
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  const isAlias = url.hostname === "openshelf.pages.dev";
  const isDeployment = base === "/api/v1" && url.hostname.endsWith(".openshelf.pages.dev");
  if (!isAlias && !isDeployment) return null;
  url.hostname = new URL(CANONICAL_WEB_ORIGIN).hostname;
  return url.href;
}
