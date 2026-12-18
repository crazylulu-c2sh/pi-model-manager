/**
 * Model discovery adapters for local / compatible endpoints.
 *
 * OpenAI-compatible listing keeps the path prefix (…/relay/v1/models) and adds
 * /v1 when missing. LM Studio native (/api/v0/models) and Ollama (/api/tags)
 * live at the server root, so those are normalized to scheme+host[:port].
 */

export type ApiKind =
	| "openai" // OpenAI-compatible: LM Studio, vLLM, SGLang, llama.cpp router, proxies...
	| "lmstudio" // LM Studio native discovery API (richer metadata)
	| "ollama" // Ollama native /api/tags
	| "anthropic"; // Anthropic-compatible: no listing API -> manual IDs

export const API_KINDS: Array<{ value: ApiKind; label: string; description: string }> = [
	{
		value: "openai",
		label: "OpenAI 호환",
		description: "LM Studio / vLLM / SGLang / llama.cpp 라우터 등 /v1/models",
	},
	{
		value: "lmstudio",
		label: "LM Studio (네이티브)",
		description: "/api/v0/models — context/max token 메타데이터 포함",
	},
	{
		value: "ollama",
		label: "Ollama",
		description: "/api/tags — 태그된 모델 목록",
	},
	{
		value: "anthropic",
		label: "Anthropic 호환",
		description: "목록 API 없음 — 모델 ID 직접 입력",
	},
];

/** models.json "api" value written for each kind. */
export const API_FOR_KIND: Record<ApiKind, string> = {
	openai: "openai-completions",
	lmstudio: "openai-completions",
	ollama: "openai-completions",
	anthropic: "anthropic-messages",
};

export interface DiscoveredModel {
	id: string;
	name?: string;
	["contextWindow"]?: number;
	["maxTokens"]?: number;
	input: Array<"text" | "image">;
}

/** Error whose code signals "this endpoint cannot list models". */
export class NoListingError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "NoListingError";
	}
}

/** Strip /v1 (and trailing slash/path noise) down to a clean root URL. */
export function normalizeRoot(url: string): string {
	const u = url.trim();
	const m = u.match(/^(https?:\/\/[^/]+)(?:\/.*)?$/);
	if (!m) throw new Error(`baseUrl 형식이 아닙니다: ${u}`);
	return m[1];
}

async function fetchJson(
	url: string,
	apiKey: string | undefined,
	signal: AbortSignal | undefined,
	timeoutMs = 15000,
): Promise<unknown> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	if (signal) {
		if (signal.aborted) controller.abort();
		else signal.addEventListener("abort", () => controller.abort(), { once: true });
	}
	try {
		const res = await fetch(url, {
			signal: controller.signal,
			headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
		});
		if (!res.ok) {
			const body = (await res.text().catch(() => "")).slice(0, 200);
			throw new Error(`HTTP ${res.status} ${res.statusText} ${body}`.trim());
		}
		return await res.json();
	} catch (err) {
		if (err instanceof Error && err.name === "AbortError") {
			if (signal?.aborted) throw err;
			throw new Error(`응답 시간 초과 (${Math.round(timeoutMs / 1000)}s): ${url}`);
		}
		throw err;
	} finally {
		clearTimeout(timer);
	}
}

interface OpenAiModel {
	id: string;
	name?: string;
	object?: string;
	["context_window"]?: number;
	["max_model_tokens"]?: number;
	["max_output_tokens"]?: number;
}

/**
 * `apiBase` is the API root pi will call (…/v1, path prefix included), so a
 * proxy such as https://gw.example/relay/v1 is listed at …/relay/v1/models.
 */
async function discoverOpenAi(apiBase: string, apiKey: string | undefined, signal: AbortSignal | undefined): Promise<DiscoveredModel[]> {
	const url = `${apiBase}/models`;
	const data = (await fetchJson(url, apiKey, signal)) as { data?: OpenAiModel[] } | OpenAiModel[];
	const list = Array.isArray(data) ? data : (data.data ?? []);
	if (!list.length) throw new Error(`${url} 로 모델 목록이 비어 왔습니다.`);
	return list
		.filter((m) => typeof m.id === "string" && m.id.length > 0)
		.map((m) => ({
			id: m.id,
			name: m.name ?? m.id,
			["contextWindow"]: m["context_window"] ?? m["max_model_tokens"],
			["maxTokens"]: m["max_output_tokens"],
			input: ["text"] as Array<"text" | "image">,
		}));
}

interface LmStudioModel {
	id: string;
	name?: string;
	meta?: { ["context_length"]?: number; ["max_tokens"]?: number };
}

async function discoverLmStudio(root: string, _apiKey: string | undefined, signal: AbortSignal | undefined): Promise<DiscoveredModel[]> {
	const data = (await fetchJson(`${root}/api/v0/models`, _apiKey, signal)) as { data?: LmStudioModel[] } | LmStudioModel[];
	const list = Array.isArray(data) ? data : (data.data ?? []);
	if (!list.length) throw new Error(`${root}/api/v0/models 로 모델 목록이 비어 왔습니다.`);
	return list
		.filter((m) => typeof m.id === "string" && m.id.length > 0)
		.map((m) => ({
			id: m.id,
			name: m.name ?? m.id,
			["contextWindow"]: m.meta?.["context_length"],
			["maxTokens"]: m.meta?.["max_tokens"],
			input: ["text"] as Array<"text" | "image">,
		}));
}

interface OllamaTag {
	name: string;
	["parameter_size"]?: string;
	details?: { context_length?: number };
}

async function discoverOllama(root: string, _apiKey: string | undefined, signal: AbortSignal | undefined): Promise<DiscoveredModel[]> {
	const data = (await fetchJson(`${root}/api/tags`, _apiKey, signal)) as { models?: OllamaTag[] };
	const list = data.models ?? [];
	if (!list.length) throw new Error(`${root}/api/tags 로 모델 목록이 비어 왔습니다 (ollama에 풀린 모델이 없나요?).`);
	return list
		.filter((m) => typeof m.name === "string" && m.name.length > 0)
		.map((m) => ({
			id: m.name,
			name: `${m.name} (${m["parameter_size"] ?? "?"})`,
			["contextWindow"]: m.details?.context_length,
			input: ["text"] as Array<"text" | "image">,
		}));
}

/**
 * Discover the models served by `baseUrl`.
 * Throws NoListingError for kinds that cannot list (anthropic) — the caller
 * should fall back to manual ID entry.
 */
export async function discoverModels(
	kind: ApiKind,
	baseUrl: string,
	apiKey: string | undefined,
	signal?: AbortSignal,
): Promise<DiscoveredModel[]> {
	const root = normalizeRoot(baseUrl);
	switch (kind) {
		case "openai":
			// Same normalization as what gets stored, so listing and inference agree.
			return discoverOpenAi(storageBaseUrl("openai", baseUrl), apiKey, signal);
		case "lmstudio":
			return discoverLmStudio(root, apiKey, signal);
		case "ollama":
			return discoverOllama(root, apiKey, signal);
		case "anthropic":
			throw new NoListingError("Anthropic 호환 API에는 모델 목록 조회가 없습니다.");
	}
}

/**
 * The baseUrl stored in models.json must be the API root, not the discovery
 * URL: pi appends /chat/completions (openai) or /v1/messages (anthropic) to it.
 * Users commonly paste the listing URL (…/v1/models), so normalize it here.
 */
export function storageBaseUrl(kind: ApiKind, raw: string): string {
	// Keep any path prefix (proxies: https://gw.example/relay/v1); only fix the
	// common mistakes: a trailing discovery path (…/models) or a missing /v1.
	let u = raw.trim().replace(/\/+$/, "");
	u = u.replace(/\/v1\/models$/, "/v1").replace(/\/models$/, "");
	if (kind === "anthropic") return u; // pi expects …/v1 for proxies; keep as entered
	if (!u.endsWith("/v1")) u += "/v1";
	return u;
}

/** Suggest a provider id from a baseUrl, e.g. http://192.0.2.10:1234/v1 + "openai" -> "openai-192.0.2.10-1234". */
export function suggestProviderId(kind: ApiKind, baseUrl: string, existing: Record<string, unknown>): string {
	let host = "local";
	try {
		const u = new URL(baseUrl.trim());
		host = (u.hostname + (u.port ? `:${u.port}` : "")).replace(/[^a-z0-9.]+/gi, "-").replace(/^-|-$/g, "").toLowerCase() || "local";
	} catch {
		// keep default
	}
	const prefix = kind === "anthropic" ? "anthropic" : kind === "openai" ? "openai" : kind;
	const base = `${prefix}-${host}`;
	let id = base;
	let n = 2;
	while (existing[id] !== undefined) id = `${base}-${n++}`;
	return id;
}
