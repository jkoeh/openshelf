import { API_BASE, hasSameOriginApi } from "../constants/config";
import type { ArticleCapture } from "./article-capture";
import type { ReadingPosition, ReadingProgressRecord } from "./reading-progress";
import { readBoundedSource, standardEbooksEpubUrl } from "./standard-ebooks";
import type {
	BookBuildsResponse,
	SourceBook,
	GenerationJob,
	CatalogResponse,
	SectionResponse,
	Manifest,
	BookManagement,
	OpenShelfSession,
	OwnerUpload,
	UserUpload,
	UserUploadsPage,
} from "../types";

class ApiError extends Error {
	constructor(
		public status: number,
		public code: string,
		message: string,
	) {
		super(message);
		this.name = "ApiError";
	}
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
	const res = init ? await fetch(url, init) : await fetch(url);
	if (!res.ok) {
		let code = "UNKNOWN";
		let message = res.statusText;
		try {
			const body = await res.json();
			if (body?.error) {
				code = body.error.code ?? code;
				message = body.error.message ?? message;
			}
		} catch {
			// response wasn't JSON, keep defaults
		}
		throw new ApiError(res.status, code, message);
	}
	return res.json() as Promise<T>;
}

export interface CatalogParams {
	q?: string;
	author?: string;
	page?: number;
	limit?: number;
	sort?: string;
}

export function fetchCatalog(params: CatalogParams = {}, _fresh = false): Promise<CatalogResponse> {
	const search = new URLSearchParams();
	if (params.q) search.set("q", params.q);
	if (params.author) search.set("author", params.author);
	if (params.page) search.set("page", String(params.page));
	if (params.limit) search.set("limit", String(params.limit));
	if (params.sort) search.set("sort", params.sort);
	const qs = search.toString();
	return fetchJson<CatalogResponse>(`${API_BASE}/catalog${qs ? `?${qs}` : ""}`, {
		cache: "no-store",
	});
}

export async function fetchSourceBooks(
	q: string,
	signal?: AbortSignal,
	language?: "en" | "zh",
	page?: number,
): Promise<{ books: SourceBook[]; total?: number; page?: number; limit?: number }> {
	return fetchJson(
		`${API_BASE}/source-books?q=${encodeURIComponent(q)}&limit=10${language ? `&language=${language}` : ""}${page ? `&page=${page}` : ""}`,
		{ cache: "no-store", ...(signal ? { signal } : {}) },
	);
}

export function sourceEpubUrl(sourceId: string): string {
	return `${API_BASE}/source-books/${encodeURIComponent(sourceId)}/epub`;
}

export async function fetchSourceEpub(sourceId: string, signal: AbortSignal): Promise<Uint8Array> {
	const direct = sourceId.startsWith("standardebooks:") ? standardEbooksEpubUrl(sourceId) : null;
	let response = await fetch(`${sourceEpubUrl(sourceId)}?inline=1`, { signal });
	if (direct && [404, 502].includes(response.status)) {
		await response.body?.cancel();
		response = await fetch(direct, { signal, credentials: "omit", redirect: "error" });
	}
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(
			response.status === 429
				? "Standard Ebooks is limiting downloads. Try again later."
				: "Could not load the book. Try again shortly.",
		);
	}
	const type = response.headers.get("Content-Type") ?? "";
	if (type.includes("text/html") || type.includes("application/xhtml")) {
		await response.body?.cancel();
		throw new Error("The source returned a web page instead of an EPUB. Try again later.");
	}
	return readBoundedSource(response, 32 * 1024 * 1024);
}

export type SessionAccess = Pick<OpenShelfSession, "csrf">;

function accountUrl(path: string): string {
	if (!hasSameOriginApi()) throw new Error("Account access requires a same-origin API.");
	return `${API_BASE}${path}`;
}

async function accountRequest<T>(
	path: string,
	{ session, method = "GET", body, signal, headers, keepalive }: {
		session?: SessionAccess;
		method?: "GET" | "POST" | "PUT" | "DELETE";
		body?: object | FormData;
		signal?: AbortSignal;
		headers?: Record<string, string>;
		keepalive?: boolean;
	} = {},
): Promise<T> {
	const multipart = body instanceof FormData;
	return fetchJson<T>(accountUrl(path), {
		method,
		credentials: "same-origin",
		redirect: "error",
		headers: {
			...(session && method !== "GET" ? { "X-CSRF-Token": session.csrf } : {}),
			...(body && !multipart ? { "Content-Type": "application/json" } : {}),
			...headers,
		},
		body: multipart ? body : body ? JSON.stringify(body) : undefined,
		signal,
		cache: "no-store",
		...(keepalive ? { keepalive } : {}),
	});
}

export function fetchSession(signal?: AbortSignal): Promise<OpenShelfSession> {
	return accountRequest("/auth/session", { signal });
}

export function signInWithGoogle(credential: string, session: SessionAccess): Promise<OpenShelfSession> {
	return accountRequest("/auth/google", { session, method: "POST", body: { credential } });
}

export function signOutAccount(session: SessionAccess): Promise<OpenShelfSession> {
	return accountRequest("/auth/logout", { session, method: "POST" });
}

function readingProgressPath(key: string): string {
	return `/reading-progress?key=${encodeURIComponent(key)}`;
}

export function fetchReadingProgress(
	key: string,
	session: SessionAccess,
	signal?: AbortSignal,
): Promise<{ progress: ReadingProgressRecord | null }> {
	return accountRequest(readingProgressPath(key), {
		signal,
		headers: { "X-CSRF-Token": session.csrf },
	});
}

export function putReadingProgress(
	key: string,
	session: SessionAccess,
	position: ReadingPosition & { revision: number },
	{ signal, keepalive }: { signal?: AbortSignal; keepalive?: boolean } = {},
): Promise<{ progress: ReadingProgressRecord }> {
	return accountRequest(readingProgressPath(key), {
		session,
		method: "PUT",
		body: position,
		signal,
		keepalive,
	});
}

export function fetchOwnerUploads(signal?: AbortSignal): Promise<{ uploads: OwnerUpload[] }> {
	return accountRequest("/admin/uploads", { signal });
}

export function fetchUserUploads(offset = 0, limit = 30, signal?: AbortSignal): Promise<UserUploadsPage> {
	return accountRequest(`/uploads?offset=${offset}&limit=${limit}`, { signal });
}

export function fetchUpload(id: string, signal?: AbortSignal): Promise<UserUpload> {
	return accountRequest(`/uploads/${encodeURIComponent(id)}`, { signal });
}

export async function fetchUploadReading(id: string, signal: AbortSignal): Promise<Uint8Array> {
	const response = await fetch(accountUrl(`/uploads/${encodeURIComponent(id)}/reading`), {
		cache: "no-store", credentials: "same-origin", redirect: "error", signal,
	});
	if (!response.ok || !response.headers.get("Content-Type")?.startsWith("application/epub+zip")) {
		await response.body?.cancel();
		throw new ApiError(response.status, "READING_UNAVAILABLE", "This reading copy is unavailable.");
	}
	return readBoundedSource(response, 32 * 1024 * 1024);
}

export function uploadUserDocument(
	session: SessionAccess,
	metadata: Pick<UserUpload, "title" | "author" | "language" | "visibility"> &
		Pick<OwnerUpload, "format">,
	bytes: Blob,
): Promise<UserUpload> {
	const body = new FormData();
	for (const [name, value] of Object.entries(metadata)) body.set(name, value);
	body.set("file", bytes, `document.${metadata.format}`);
	body.set("rights", "yes");
	if (metadata.visibility === "public") body.set("publish", "yes");
	return accountRequest("/uploads", { session, method: "POST", body });
}

export function uploadUserArticle(
	session: SessionAccess,
	body: ArticleCapture,
	signal?: AbortSignal,
): Promise<UserUpload> {
	return accountRequest("/uploads/articles", {
		session,
		method: "POST",
		body,
		signal,
		headers: { "X-Article-Consent": "yes" },
	});
}

export function createGenerationJob(sourceId: string, session?: SessionAccess): Promise<GenerationJob> {
	const body = { source_id: sourceId };
	if (session) return accountRequest("/generation-jobs", { session, method: "POST", body });
	return fetchJson<GenerationJob>(`${API_BASE}/generation-jobs`, {
		method: "POST",
		credentials: "omit",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
		cache: "no-store",
	});
}

export function fetchGenerationJob(id: string, signal?: AbortSignal): Promise<GenerationJob> {
	return fetchJson<GenerationJob>(`${API_BASE}/generation-jobs/${encodeURIComponent(id)}`, {
		signal,
		cache: "no-store",
	});
}

export function retryGenerationJob(id: string, session: SessionAccess): Promise<GenerationJob> {
	return accountRequest(`/generation-jobs/${encodeURIComponent(id)}/retry`, { session, method: "POST", body: {} });
}

export function cancelGenerationJob(id: string, session: SessionAccess): Promise<GenerationJob> {
	return accountRequest(`/generation-jobs/${encodeURIComponent(id)}/cancel`, { session, method: "POST", body: {} });
}

export function regenerateGenerationJob(sourceId: string, session: SessionAccess): Promise<GenerationJob> {
	return accountRequest("/generation-jobs", { session, method: "POST", body: { source_id: sourceId, regenerate: true } });
}

export function requestExpressiveGenerationJob(
	sourceId: string,
	session: SessionAccess,
	regenerate: boolean,
): Promise<GenerationJob> {
	return accountRequest("/generation-jobs", {
		session,
		method: "POST",
		body: { source_id: sourceId, mode: "expressive", regenerate },
	});
}

function bookPath(author: string, title: string): string {
	return `/books/${encodeURIComponent(author)}/${encodeURIComponent(title)}`;
}

export function fetchBook(author: string, title: string, fresh = false, signal?: AbortSignal, credentials?: RequestCredentials): Promise<Manifest> {
	return fetchJson<Manifest>(
		`${API_BASE}${bookPath(author, title)}`,
		fresh || author === "user-book" || signal || credentials
			? { ...(fresh || author === "user-book" ? { cache: "no-store" } : {}), ...(author === "user-book" ? { redirect: "error" } : {}), ...(signal ? { signal } : {}), ...(credentials ? { credentials } : {}) }
			: undefined,
	);
}

export function fetchBookManagement(
	author: string,
	title: string,
	signal?: AbortSignal,
): Promise<BookManagement> {
	return accountRequest(
		`${bookPath(author, title)}/management`,
		{ signal },
	);
}

export function deleteBook(
	author: string,
	title: string,
	session: SessionAccess,
): Promise<{ deleted: true }> {
	return accountRequest(bookPath(author, title), { session, method: "DELETE" });
}

export function fetchBookBuilds(author: string, title: string, signal?: AbortSignal, credentials?: RequestCredentials): Promise<BookBuildsResponse> {
	return fetchJson<BookBuildsResponse>(`${API_BASE}${bookPath(author, title)}/builds`, {
		cache: "no-store",
		...(author === "user-book" ? { redirect: "error" } : {}),
		...(signal ? { signal } : {}),
		...(credentials ? { credentials } : {}),
	});
}

export function fetchSection(
	author: string,
	title: string,
	sequence: number,
	rendition: string,
	build: string,
	signal?: AbortSignal,
	credentials?: RequestCredentials,
	fresh = false,
): Promise<SectionResponse> {
	const search = new URLSearchParams({ rendition, build });
	return fetchJson<SectionResponse>(
		`${API_BASE}${bookPath(author, title)}/sections/${sequence}?${search}`,
		author === "user-book" || signal || credentials || fresh
			? { ...(author === "user-book" || fresh ? { cache: "no-store" } : {}), ...(author === "user-book" ? { redirect: "error" } : {}), ...(signal ? { signal } : {}), ...(credentials ? { credentials } : {}) }
			: undefined,
	);
}

export function audioUrl(
	author: string,
	title: string,
	sequence: number,
	rendition: string,
	build: string,
): string {
	const search = new URLSearchParams({ rendition, build });
	return `${API_BASE}${bookPath(author, title)}/sections/${sequence}/audio?${search}`;
}

export function coverUrl(author: string, title: string): string {
	return `${API_BASE}${bookPath(author, title)}/cover`;
}

export function epubUrl(author: string, title: string): string {
	return `${API_BASE}${bookPath(author, title)}/epub`;
}

export async function fetchPublishedEpub(
	author: string,
	title: string,
	signal: AbortSignal,
	credentials: RequestCredentials | undefined,
): Promise<Uint8Array> {
	const response = await fetch(epubUrl(author, title), {
		cache: "no-store", redirect: "error", signal, credentials,
	});
	if (!response.ok || !response.headers.get("Content-Type")?.startsWith("application/epub+zip")) {
		await response.body?.cancel();
		throw new Error("This reading copy is unavailable.");
	}
	return readBoundedSource(response, 32 * 1024 * 1024);
}

export { ApiError };
