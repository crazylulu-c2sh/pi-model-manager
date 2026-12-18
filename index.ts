/**
 * /models — interactive models.json manager for local AI providers.
 *
 * Adds/removes providers and models in ~/.pi/agent/models.json:
 *  - endpoint URL -> fetches the model list (OpenAI-compatible /v1/models,
 *    LM Studio /api/v0/models, Ollama /api/tags)
 *  - multi-select which models to include
 *  - per-model metadata (context window, max tokens, vision, reasoning,
 *    compat template) with sensible defaults
 *  - every save backs up models.json first (keeps 5 most recent)
 *
 * After saving, open `/model` (it reloads models.json) to pick a model.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	loadModelsFile,
	saveModelsFile,
	upsertModels,
	removeModels,
	removeProvider,
	restoreModelsBackup,
	findModels,
	setSamplingParams,
	type ModelsFile,
	type SaveResult,
	type ModelEntry,
	type ProviderEntry,
} from "./models-json.ts";
import {
	API_KINDS,
	API_FOR_KIND,
	discoverModels,
	NoListingError,
	storageBaseUrl,
	suggestProviderId,
	type ApiKind,
	type DiscoveredModel,
} from "./discovery.ts";
import { showMultiSelect, type MultiSelectItem } from "./multiselect.ts";
import {
	MODEL_THINKING_LEVELS,
	setModelThinkingLevel,
	updateModelThinkingLevels,
	readSettings,
} from "./settings-json.ts";

/** 65536 -> "64K", 262144 -> "256K", 1048576 -> "1M", 128000 -> "128000" (not a 1024 multiple). */
function formatTokens(n: number | undefined): string {
	if (!n || n <= 0) return "?";
	if (n >= 1_000_000 && n % 1_000_000 === 0) return `${(n / 1_000_000).toFixed(0)}M`;
	if (n >= 1024 && n % 1024 === 0) {
		const k = n / 1024;
		return k >= 1024 ? `${(k / 1024).toFixed(0)}M` : `${k}K`;
	}
	return String(n);
}

/** Accept "64k" / "64K" / "1m" / "65536" -> tokens. Returns NaN when invalid. */
function parseTokens(raw: string): number {
	const v = raw.trim().toLowerCase().replace(/[,\s_]/g, "");
	const m = v.match(/^(\d+(?:\.\d+)?)([km])?$/
	); 
	if (!m) return NaN;
	const num = Number(m[1]);
	if (!Number.isFinite(num)) return NaN;
	switch (m[2]) {
		case "k":
			return Math.round(num * 1024);
		case "m":
			// Binary like "k": "1m" = 1,048,576 (what 1M-context models such as Qwen4 report).
			return Math.round(num * 1024 * 1024);
		default:
			return Math.round(num);
	}
}

async function ask(ctx: ExtensionContext, label: string, placeholder: string, allowEmpty = false): Promise<string | undefined> {
	const value = await ctx.ui.input(label, placeholder);
	if (value === undefined) return undefined;
	const v = value.trim();
	if (!v) return allowEmpty ? "" : undefined;
	return v;
}

/**
 * Ask for and persist a default effort (settings.json modelThinkingLevels) for
 * a batch of models, each via one select. `key` is exactly
 * `${provider}/${modelId}`; `current` pre-fills the prompt.
 */
async function setEffortBatch(
	ctx: ExtensionContext,
	items: { key: string; label: string; current?: string }[],
): Promise<void> {
	for (const item of items) {
		const level = await ctx.ui.select(
			`기본 effort — ${item.label}${item.current ? ` (현재: ${item.current})` : ""}`,
			MODEL_THINKING_LEVELS.map((l) => l),
		);
		if (!level) continue;
		const [provider, ...rest] = item.key.split("/");
		setModelThinkingLevel(provider, rest.join("/"), level);
		settingsDirty = true;
		ctx.ui.notify(`${item.key} 기본 effort: ${level}`, "info");
	}
}

function confirm(ctx: ExtensionContext, title: string, message: string): Promise<boolean> {
	return ctx.ui.confirm(title, message);
}

async function reloadRegistry(ctx: ExtensionContext): Promise<void> {
	try {
		// Re-read models.json only: no remote catalog fetches, and never hang the menu.
		await ctx.modelRegistry.refresh({ allowNetwork: false, signal: AbortSignal.timeout(10_000) });
	} catch (err) {
		ctx.ui.notify(`모델 레지스트리 재로딩 실패: ${err instanceof Error ? err.message : String(err)}`, "warning");
	}
}

const isConfigError = (line: string): boolean => /models\.json|^Provider "/.test(line);
const configErrorLines = (error: string | undefined): string[] =>
	(error ?? "").split(/\n\n+/).map((l) => l.trim()).filter((l) => l && isConfigError(l));

/**
 * Save models.json, reload pi's registry so this session sees the change, and
 * surface any *new* config error pi reports (parse/schema, or a provider that
 * no longer composes). Errors that already existed before this save, and
 * availability errors (unreachable endpoint), are not blamed on the save.
 * Returns restored=true when the user rolled the save back.
 */
async function saveAndReload(ctx: ExtensionContext, file: ModelsFile): Promise<{ saved: SaveResult; restored: boolean }> {
	const before = new Set(configErrorLines(ctx.modelRegistry.getError()));
	const saved = saveModelsFile(file);
	await reloadRegistry(ctx);
	const fresh = configErrorLines(ctx.modelRegistry.getError()).filter((l) => !before.has(l));
	if (!fresh.length) return { saved, restored: false };

	ctx.ui.notify(`pi가 새 models.json 에서 오류를 보고했습니다:\n${fresh.join("\n")}`, "error");
	if (!saved.backup || !(await ctx.ui.confirm("models.json 복원", `방금 만든 백업으로 되돌릴까요?\n${saved.backup}`))) {
		return { saved, restored: false };
	}
	restoreModelsBackup(saved.backup, saved.path);
	await reloadRegistry(ctx);
	ctx.ui.notify("백업으로 복원했습니다.", "info");
	return { saved, restored: true };
}

/**
 * Before removing models: name any that are the active model of this session
 * or settings.json's default, and ask for an explicit OK.
 */
async function confirmRemovingInUse(ctx: ExtensionContext, providerId: string, modelIds: string[] | "all"): Promise<boolean> {
	const hits = (prov: string | undefined, id: string | undefined): boolean =>
		prov === providerId && id !== undefined && (modelIds === "all" || modelIds.includes(id));
	const warnings: string[] = [];
	if (hits(ctx.model?.provider, ctx.model?.id)) warnings.push(`현재 세션 모델: ${ctx.model!.provider}/${ctx.model!.id}`);
	let settings: ReturnType<typeof readSettings> = {};
	try {
		settings = readSettings();
	} catch {
		// readSettings errors are reported when we try to edit it
	}
	if (hits(settings.defaultProvider, settings.defaultModel)) warnings.push(`settings.json 기본 모델: ${settings.defaultProvider}/${settings.defaultModel}`);
	if (!warnings.length) return true;
	return ctx.ui.confirm(
		"사용 중인 모델 제거",
		`${warnings.join("\n")}\n\n제거하면 이 모델로의 다음 요청/다음 실행이 실패합니다. 먼저 /model 로 다른 모델로 바꾸는 것을 권장합니다. 그래도 제거할까요?`,
	);
}

/** Remove the given settings.json effort keys in one write, after asking. */
async function cleanupEffortKeys(ctx: ExtensionContext, keys: string[]): Promise<void> {
	if (!keys.length) return;
	if (!(await confirm(ctx, "기본 effort 설정 제거", `settings.json 의 ${keys.length}개 effort 설정도 함께 삭제할까요?`))) return;
	updateModelThinkingLevels(Object.fromEntries(keys.map((k) => [k, undefined])));
	settingsDirty = true;
	ctx.ui.notify(`${keys.length}개 effort 설정 제거됨.`, "info");
}

/**
 * Set when this /models run wrote settings.json. pi keeps settings in memory
 * (loaded at startup) and looks up per-model effort there on a model switch,
 * so edits written to disk are invisible to the running session until a reload.
 */
let settingsDirty = false;

/** settings.json per-model effort for `provider/modelId`, read fresh from disk. */
function diskModelThinkingLevel(provider: string, modelId: string): string | undefined {
	try {
		return readSettings().modelThinkingLevels?.[`${provider}/${modelId}`];
	} catch {
		return undefined; // unreadable settings: leave pi's choice alone
	}
}

async function runMenu(ctx: ExtensionContext, pi: ExtensionAPI): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify("models.json 편집은 TUI 모드에서만 가능합니다 (pi를 인터랙티브로 실행하세요).", "error");
		return;
	}
	ctx.ui.setStatus("models", "models.json 매니저");
	try {
		for (;;) {
			const choice = await ctx.ui.select(
				"models.json 매니저",
				[
					"＋ 프로바이더 추가 (URL 입력 → 모델 발견)",
					"＋ 기존 프로바이더에 모델 추가",
					"－ 모델 제거",
					"－ 프로바이더 제거",
					"✎ samplingParams 일괄 변경",
					"완료",
				],
			);
			if (!choice) break;

			try {
				if (choice.startsWith("＋ 프로바이더 추가")) {
					await addProviderFlow(ctx, pi);
				} else if (choice.startsWith("＋ 기존")) {
					await addModelsToExistingFlow(ctx, pi);
				} else if (choice.startsWith("－ 모델")) {
					await removeModelsFlow(ctx);
				} else if (choice.startsWith("－ 프로바이더")) {
					await removeProviderFlow(ctx);
				} else if (choice.startsWith("✎ samplingParams")) {
					await bulkSamplingParamsFlow(ctx);
				} else {
					break;
				}
			} catch (err) {
				ctx.ui.notify(`오류: ${err instanceof Error ? err.message : String(err)}`, "error");
			}
		}
	} finally {
		ctx.ui.setStatus("models", undefined);
	}
}

// ────────────────────────────────────────────────────────────────
// Discovery + metadata
// ────────────────────────────────────────────────────────────────

async function askApiKey(ctx: ExtensionContext, kind: ApiKind): Promise<string> {
	const note =
		kind === "anthropic"
			? "실제 키, $ENV_VAR, 또는 !command 입력 (공백이면 헤더 없이 요청)"
			: "로컬 서버면 더미 키('lm-studio' 등) 또는 $ENV_VAR (공백 가능)";
	const value = await ctx.ui.input("API 키", note);
	return value?.trim() ?? "";
}

async function discoverOrManual(
	ctx: ExtensionContext,
	kind: ApiKind,
	baseUrl: string,
	apiKey: string,
): Promise<DiscoveredModel[]> {
	try {
		const models = await discoverModels(kind, baseUrl, apiKey || undefined);
		ctx.ui.notify(`${models.length}개 모델을 발견했습니다.`, "info");
		return models;
	} catch (err) {
		if (err instanceof NoListingError) {
			// expected for anthropic
		} else {
			ctx.ui.notify(`모델 목록 조회 실패: ${err instanceof Error ? err.message : String(err)}`, "warning");
		}
	}
	// Manual fallback: keep asking for model ids until the user is done.
	const ids: DiscoveredModel[] = [];
	for (;;) {
		const id = await ctx.ui.input("모델 ID 직접 입력 (마지막에 공백으로 종료)", "예: qwen2.5-coder:7b");
		if (id === undefined) break; // cancelled
		const v = id.trim();
		if (!v) break;
		ids.push({ id: v, name: v, input: ["text"] });
	}
	if (!ids.length) throw new Error("모델 목록이 비어 있어 진행할 수 없습니다.");
	return ids;
}

interface CompatOption {
	value: string;
	label: string;
	apply(entry: ModelEntry): void;
}

/** Recommended Qwen thinking-mode sampling (also the default for the bulk editor). */
/** contextWindow written for a new model when neither the user, discovery nor a preset set one ("128k"). */
const DEFAULT_CONTEXT_WINDOW = 131_072;

/** maxTokens written for a new model when neither the user, discovery nor a preset set one. */
const DEFAULT_MAX_TOKENS = 32_768;

const QWEN_SAMPLING_PARAMS = { temperature: 1, top_p: 0.95, top_k: 20, min_p: 0 };

/**
 * Qwen4 (e.g. Qwen4-35B-A3B) best practices, from the model card:
 * https://huggingface.co/Qwen/Qwen4-35B-A3B#best-practices
 * - thinking mode:     temperature 1.0, top_p 0.95, top_k 20, min_p 0, presence_penalty 0,   repetition_penalty 1
 * - non-thinking mode: temperature 0.7, top_p 0.80, top_k 20, min_p 0, presence_penalty 1.5, repetition_penalty 1
 * - reasoning_effort: off | low | high (default) | xhigh, via chat_template_kwargs;
 *   enable_thinking=false == effort "off"; preserve_thinking on by default
 * - 1,048,576 native context; reasoning output up to 262,144 tokens; vision input
 */
const QWEN4_SAMPLING_PARAMS = { temperature: 1, top_p: 0.95, top_k: 20, min_p: 0, presence_penalty: 0, repetition_penalty: 1 };
const QWEN4_SAMPLING_BY_LEVEL = { off: { temperature: 0.7, top_p: 0.8, presence_penalty: 1.5 } };
const QWEN4_CONTEXT_WINDOW = 1_048_576;
const QWEN4_MAX_TOKENS = 262_144;

/** Fields a preset owns: cleared before applying another preset (or "none"). */
function clearPresetFields(e: ModelEntry): void {
	delete e["thinkingLevelMap"];
	delete e.compat;
	delete e["samplingParamsByThinkingLevel"];
}

const COMPAT_OPTIONS: CompatOption[] = [
	{
		value: "none",
		label: "없음 (기본)",
		apply: () => {},
	},
	{
		value: "qwen",
		label: "Qwen 스타일 (chat-template enable_thinking)",
		apply: (e) => {
			clearPresetFields(e);
			e.reasoning = true;
			e["thinkingLevelMap"] = { off: null, minimal: null, low: "low", medium: "medium", high: null, xhigh: "xhigh" };
			e.compat = {
				supportsDeveloperRole: false,
				supportsReasoningEffort: false,
				thinkingFormat: "chat-template",
				chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" }, preserve_thinking: true },
			};
			e["samplingParams"] = { ...QWEN_SAMPLING_PARAMS };
		},
	},
	{
		value: "qwen4",
		label: "Qwen4 스타일 (reasoning_effort off/low/high/xhigh, 모드별 샘플링)",
		apply: (e) => {
			clearPresetFields(e);
			e.reasoning = true;
			e.input = ["text", "image"];
			// pi levels -> Qwen4 reasoning_effort. Qwen4 has no minimal/medium: hide them.
			// "off" stays unmapped: pi sends enable_thinking=false and omits the effort.
			e["thinkingLevelMap"] = { minimal: null, low: "low", medium: null, high: "high", xhigh: "xhigh" };
			e.compat = {
				supportsDeveloperRole: false,
				supportsReasoningEffort: false,
				thinkingFormat: "chat-template",
				chatTemplateKwargs: {
					enable_thinking: { $var: "thinking.enabled" },
					reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
					preserve_thinking: true,
				},
			};
			e["samplingParams"] = { ...QWEN4_SAMPLING_PARAMS };
			e["samplingParamsByThinkingLevel"] = structuredClone(QWEN4_SAMPLING_BY_LEVEL);
			// Model-card limits, unless the user (or discovery) already set them.
			e["contextWindow"] ??= QWEN4_CONTEXT_WINDOW;
			e["maxTokens"] ??= QWEN4_MAX_TOKENS;
		},
	},
	{
		value: "openai-reasoning",
		label: "OpenAI 스타일 (reasoning_effort)",
		apply: (e) => {
			clearPresetFields(e);
			e.reasoning = true;
			e.compat = { supportsReasoningEffort: true };
		},
	},
];

function emptyEntryFromDiscovered(m: DiscoveredModel): ModelEntry {
	const entry: ModelEntry = {
		id: m.id,
		name: m.name ?? m.id,
		input: m.input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	if (m["contextWindow"]) entry["contextWindow"] = m["contextWindow"];
	if (m["maxTokens"]) entry["maxTokens"] = m["maxTokens"];
	return entry;
}

/** Prompt for one model's metadata. Returns the entry, or null on cancel. */
async function editMetadata(ctx: ExtensionContext, m: DiscoveredModel, existing: ModelEntry | undefined): Promise<ModelEntry | null> {
	const entry: ModelEntry = existing ? { ...existing } : emptyEntryFromDiscovered(m);

	const name = await ask(ctx, `디스플레이 이름 (${entry.name ?? m.id})`, m.id);
	if (name !== undefined) entry.name = name;

	const ctxLabel = entry["contextWindow"] ? `현재: ${formatTokens(entry["contextWindow"])}` : `공백이면 기본 ${formatTokens(DEFAULT_CONTEXT_WINDOW)}`;
	const ctxWin = await ask(ctx, `컨텍스트 윈도우 (${ctxLabel} — 64k, 128k, 1m 입력 가능)`, formatTokens(entry["contextWindow"] ?? DEFAULT_CONTEXT_WINDOW));
	if (ctxWin !== undefined && ctxWin.trim()) {
		const n = parseTokens(ctxWin);
		if (Number.isFinite(n) && n > 0) entry["contextWindow"] = n;
		else ctx.ui.notify(`"${ctxWin}" 을(를) 해석할 수 없습니다 — 무시합니다.`, "warning");
	}
	const maxTokLabel = entry["maxTokens"] ? `현재: ${formatTokens(entry["maxTokens"])}` : `공백이면 기본 ${formatTokens(DEFAULT_MAX_TOKENS)}`;
	const maxTok = await ask(ctx, `최대 출력 (${maxTokLabel} — 32k, 64k 입력 가능)`, formatTokens(entry["maxTokens"] ?? DEFAULT_MAX_TOKENS));
	if (maxTok !== undefined && maxTok.trim()) {
		const n = parseTokens(maxTok);
		if (Number.isFinite(n) && n > 0) entry["maxTokens"] = n;
		else ctx.ui.notify(`"${maxTok}" 을(를) 해석할 수 없습니다 — 무시합니다.`, "warning");
	}

	if (!(entry.input ?? []).includes("image")) {
		if (await ctx.ui.confirm("비전 (이미지) 입력을 지원하나요?", "input: [text, image] 로 설정합니다.")) {
			entry.input = ["text", "image"];
		}
	} else if (await ctx.ui.confirm("비전 입력이 이미 켜져 있습니다. 유지할까요?", "No 를 누르면 text 전용으로 변경됩니다.")) {
		// keep
	} else {
		entry.input = ["text"];
	}

	if (entry.reasoning && !(await ctx.ui.confirm("추론(reasoning) 모델이 이미 설정되어 있습니다. 유지할까요?", "No 를 누르면 reasoning: false, compat/thinkingLevelMap/모드별 샘플링 삭제."))) {
		entry.reasoning = false;
		clearPresetFields(entry);
	}

	const compatChoice = await ctx.ui.select(
		"레이어/호환 템플릿",
		COMPAT_OPTIONS.map((o) => o.label),
	);
	if (compatChoice) {
		const opt = COMPAT_OPTIONS.find((o) => o.label === compatChoice);
		if (opt) {
			if (opt.value === "none") {
				entry.reasoning = entry.reasoning ?? false;
				clearPresetFields(entry);
			} else {
				opt.apply(entry);
			}
		}
	}

	// After the preset, so a preset's own limits (e.g. Qwen4 1M / 262,144) win over the generic defaults.
	entry["contextWindow"] ??= DEFAULT_CONTEXT_WINDOW;
	entry["maxTokens"] ??= DEFAULT_MAX_TOKENS;

	if (!(await ctx.ui.confirm(`${m.id} 등록 내용 확정`, `name: ${entry.name ?? entry.id}\ncontext: ${formatTokens(entry["contextWindow"])}, maxTokens: ${formatTokens(entry["maxTokens"])}\ninput: ${(entry.input ?? []).join(", ")}, reasoning: ${entry.reasoning ? "true" : "false"}\nsamplingParams: ${JSON.stringify(entry["samplingParams"] ?? null)}${entry["samplingParamsByThinkingLevel"] ? `\nbyThinkingLevel: ${JSON.stringify(entry["samplingParamsByThinkingLevel"])}` : ""}`))) {
		return null;
	}
	return entry;
}

// ────────────────────────────────────────────────────────────────
// Flows
// ────────────────────────────────────────────────────────────────

interface ProviderTarget {
	id: string;
	kind: ApiKind;
	baseUrl: string;
	apiKey: string;
	provider: ProviderEntry; // existing entry or the new one being built
}

function providerApiKind(p: ProviderEntry): ApiKind {
	if (p.api === "anthropic-messages") return "anthropic";
	return "openai";
}

async function resolveTarget(ctx: ExtensionContext, file: ModelsFile, isNew: boolean): Promise<ProviderTarget | undefined> {
	if (!isNew) {
		const ids = Object.keys(file.providers);
		if (!ids.length) {
			ctx.ui.notify("models.json에 프로바이더가 없습니다 — 먼저 추가하세요.", "warning");
			return undefined;
		}
		const id = await ctx.ui.select("프로바이더 선택", [...ids, "← 취소"]);
		if (!id || id.startsWith("←")) return undefined;
		// Discovery needs the stored key resolved ($ENV / !command), as pi would.
		let apiKey = "";
		try {
			apiKey = (await ctx.modelRegistry.getApiKeyForProvider(id)) ?? "";
		} catch {
			// fall back to an unauthenticated listing
		}
		return { id, kind: providerApiKind(file.providers[id]), baseUrl: file.providers[id].baseUrl ?? "", apiKey, provider: {} };
	}

	const kindLabel = await ctx.ui.select("API 타입", API_KINDS.map((k) => `${k.label} — ${k.description}`));
	if (!kindLabel) return undefined;
	const kind = API_KINDS.find((k) => kindLabel.startsWith(k.label))!.value;

	const baseUrl = await ask(ctx, "Base URL (스킴 포함, /models 없이)", kind === "ollama" ? "http://localhost:11434" : "http://localhost:1234/v1");
	if (!baseUrl) return undefined;
	// Users often paste the discovery URL (…/v1/models); pi needs the API root.
	let storedBase: string;
	try {
		storedBase = storageBaseUrl(kind, baseUrl);
	} catch (err) {
		ctx.ui.notify(`baseUrl 형식이 아닙니다: ${err instanceof Error ? err.message : String(err)}`, "error");
		return undefined;
	}

	let apiKey = await askApiKey(ctx, kind);
	if (!apiKey) {
		if (await ctx.ui.confirm("API 키 없음", "키 없이 저장하면 /model 에 모델이 안 보일 수 있습니다. 더미 키를 쓰까요?")) {
			apiKey = "dummy";
		}
	}
	const providerId = await ask(ctx, "Provider ID", suggestProviderId(kind, storedBase, file.providers)) ?? "";
	if (!providerId) return undefined;

	const provider: ProviderEntry = {
		api: API_FOR_KIND[kind],
		baseUrl: storedBase,
		...(apiKey ? { apiKey } : {}),
	};
	return { id: providerId, kind, baseUrl: storedBase, apiKey, provider };
}

async function applyModelsToProvider(
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	file: ModelsFile,
	target: ProviderTarget,
	discovered: DiscoveredModel[],
	providerToInstall: ProviderEntry,
): Promise<void> {
	// Multi-select which of the discovered models to register.
	const existing = new Set((file.providers[target.id]?.models ?? []).map((m) => m.id));
	const items: MultiSelectItem[] = discovered.map((m) => ({
		value: m.id,
		label: m["contextWindow"] ? `${m.name ?? m.id}  (${formatTokens(m["contextWindow"])} ctx)` : m.name ?? m.id,
		description: existing.has(m.id) ? "이미 models.json에 있음 (업데이트)" : undefined,
	}));

	const result = await showMultiSelect(ctx, `모델 선택 — ${target.id} (발견 ${discovered.length}개)`, items);
	if (result.cancelled) return;
	const chosen = result.selected;
	if (!chosen.length) {
		ctx.ui.notify("모델을 선택하지 않았습니다 — 취소.", "info");
		return;
	}

	// Metadata: ask once and reuse, or ask per model.
	const reuse = await ctx.ui.confirm(
		"메타데이터 입력 방식",
		`${chosen.length}개 모델에 동일한 설정을 적용할까요? (No = 모델별로 개별 입력)`,
	);
	const entries: ModelEntry[] = [];
	let template: ModelEntry | null = null;
	for (const id of chosen) {
		const m = discovered.find((d) => d.id === id)!;
		const prev = (file.providers[target.id]?.models ?? []).find((p) => p.id === id);
		if (reuse) {
			if (!template) {
				const e = await editMetadata(ctx, m, prev);
				if (!e) continue;
				template = { ...e, id: "" };
			}
			// Deep-clone so each entry owns its compat/samplingParams objects.
			entries.push({ ...structuredClone(template), id: m.id, name: m.name ?? m.id });
		} else {
			const e = await editMetadata(ctx, m, prev);
			if (e) entries.push(e);
		}
	}
	if (!entries.length) {
		ctx.ui.notify("등록할 모델이 없습니다 — 취소.", "info");
		return;
	}

	// Install provider-level fields. A brand-new entry gets the full definition;
	// for an existing provider only fill in fields that were still missing
	// (e.g. a provider that had no api/baseUrl before).
	const existingProvider = file.providers[target.id];
	if (!existingProvider) {
		file.providers[target.id] = { ...providerToInstall };
	} else {
		// Existing providers: fill missing fields, and auto-repair a baseUrl
		// that points at a discovery path (…/models) — pi needs the API root.
		let repaired = false;
		for (const [key, value] of Object.entries(providerToInstall)) {
			const current = (existingProvider as Record<string, unknown>)[key];
			if (current === undefined && value !== undefined) {
				(existingProvider as Record<string, unknown>)[key] = value;
				repaired = repaired || key === "apiKey";
			}
		}
		if (providerToInstall.baseUrl && existingProvider.baseUrl !== providerToInstall.baseUrl) {
			// "Add provider" with an existing ID: the models were discovered at the
			// newly entered URL, so the provider must point there too.
			ctx.ui.notify(`${target.id} baseUrl: ${existingProvider.baseUrl ?? "(없음)"} → ${providerToInstall.baseUrl}`, "warning");
			existingProvider.baseUrl = providerToInstall.baseUrl;
		} else if (existingProvider.baseUrl && existingProvider.api === "openai-completions") {
			// Repair a stored discovery URL (…/models) or missing /v1. Only for
			// OpenAI-compatible providers, and never invent a baseUrl that was absent.
			const fixedBase = storageBaseUrl(target.kind, existingProvider.baseUrl);
			if (existingProvider.baseUrl !== fixedBase) {
				existingProvider.baseUrl = fixedBase;
				repaired = true;
			}
		}
		if (repaired) ctx.ui.notify(`${target.id} 의 baseUrl/apiKey 을(를) 자동으로 수정했습니다.`, "warning");
	}
	upsertModels(file, target.id, entries);

	const { saved, restored } = await saveAndReload(ctx, file);
	if (restored) return;
	ctx.ui.notify(`models.json 저장됨: ${target.id} ${entries.length}개 모델 (${saved.path} — 자동 백업 생성)`, "info");

	// Offer a default effort (settings.json modelThinkingLevels) for newly added models.
	const freshIds = entries.filter((e) => !existing.has(e.id)).map((e) => e.id);
	if (freshIds.length && (await confirm(ctx, "기본 effort 지정", `${freshIds.length}개 새 모델에 기본 effort(생각 레벨)를 settings.json 에 저장할까요?`))) {
		const settings = readSettings();
		await setEffortBatch(
			ctx,
			freshIds.map((id) => ({
				key: `${target.id}/${id}`,
				label: id,
				current: settings.modelThinkingLevels?.[`${target.id}/${id}`],
			})),
		);
	}

	// Offer an immediate switch for models already known to the registry.
	if (chosen.length) {
		const firstId = chosen[0];
		const model = ctx.modelRegistry.find(target.id, firstId);
		if (model) {
			if (await ctx.ui.confirm("모델 바로 전환", `지금 ${target.id}/${firstId} 로 전환할까요?`)) {
				const ok = await pi.setModel(model);
				ctx.ui.notify(ok ? "모델 전환 완료." : "모델 전환 실패 (인증?) — /model 을 열어 선택하세요.", ok ? "info" : "error");
			}
		} else {
			ctx.ui.notify(`${target.id}/${firstId} 이(가) 레지스트리에 없습니다 — /model 에서 확인하세요.`, "warning");
		}
	}
}

async function addProviderFlow(ctx: ExtensionContext, pi: ExtensionAPI): Promise<void> {
	const file = loadModelsFile();
	const target = await resolveTarget(ctx, file, true);
	if (!target) return;
	if (file.providers[target.id]) {
		if (!(await confirm(ctx, "이미 존재하는 Provider ID", `${target.id} 이(가) 이미 있습니다. 메타/모델을 업데이트하고 계속할까요?`))) return;
	}
	const discovered = await discoverOrManual(ctx, target.kind, target.baseUrl, target.apiKey);
	await applyModelsToProvider(ctx, pi, file, target, discovered, target.provider);
}

async function addModelsToExistingFlow(ctx: ExtensionContext, pi: ExtensionAPI): Promise<void> {
	const file = loadModelsFile();
	const target = await resolveTarget(ctx, file, false);
	if (!target) return;
	const discovered = await discoverOrManual(ctx, target.kind, target.baseUrl, target.apiKey);
	await applyModelsToProvider(ctx, pi, file, target, discovered, target.provider);
}

async function removeModelsFlow(ctx: ExtensionContext): Promise<void> {
	const file = loadModelsFile();
	const ids = Object.keys(file.providers).filter((id) => (file.providers[id].models ?? []).length > 0);
	if (!ids.length) {
		ctx.ui.notify("제거할 모델이 있는 프로바이더가 없습니다.", "info");
		return;
	}
	const id = await ctx.ui.select("프로바이더 선택", [...ids, "← 취소"]);
	if (!id || id.startsWith("←")) return;
	const models = file.providers[id].models!;
	const items: MultiSelectItem[] = models.map((m) => ({
		value: m.id,
		label: m.name ?? m.id,
		description: `ctx ${formatTokens(m["contextWindow"])}`,
	}));
	const result = await showMultiSelect(ctx, `제거할 모델 선택 — ${id}`, items);
	if (result.cancelled || !result.selected.length) return;
	if (!(await confirm(ctx, "모델 제거", `${result.selected.length}개 모델을 models.json에서 제거할까요? (자동 백업 생성)`))) return;
	if (!(await confirmRemovingInUse(ctx, id, result.selected))) return;

	removeModels(file, id, new Set(result.selected));
	let providerRemoved = false;
	if (!file.providers[id].models?.length) {
		if (await confirm(ctx, "프로바이더도 함께 제거?", `${id} 에 남은 모델이 없습니다.`)) {
			removeProvider(file, id);
			providerRemoved = true;
		}
		// Otherwise keep the provider with its baseUrl/apiKey and no "models" key
		// (removeModels already dropped it) — valid for pi.
	}
	const { saved, restored } = await saveAndReload(ctx, file);
	if (restored) return;
	ctx.ui.notify(`${result.selected.length}개 모델 제거됨 (${saved.path})`, "info");

	// Clean up default-effort entries (settings.json modelThinkingLevels) for the removed models.
	const settings = readSettings();
	const removedKeys = new Set(result.selected.map((m) => `${id}/${m}`));
	await cleanupEffortKeys(
		ctx,
		Object.keys(settings.modelThinkingLevels ?? {}).filter((k) => (providerRemoved ? k.startsWith(`${id}/`) : removedKeys.has(k))),
	);
}

async function removeProviderFlow(ctx: ExtensionContext): Promise<void> {
	const file = loadModelsFile();
	const ids = Object.keys(file.providers);
	if (!ids.length) {
		ctx.ui.notify("models.json에 제거할 프로바이더가 없습니다.", "info");
		return;
	}
	const id = await ctx.ui.select("제거할 프로바이더", [...ids, "← 취소"]);
	if (!id || id.startsWith("←")) return;
	const count = file.providers[id].models?.length ?? 0;
	if (!(await confirm(ctx, "프로바이더 제거", `${id} (${count}개 모델) 전체를 제거할까요? (자동 백업 생성)`))) return;
	if (!(await confirmRemovingInUse(ctx, id, "all"))) return;
	removeProvider(file, id);
	const { saved, restored } = await saveAndReload(ctx, file);
	if (restored) return;
	ctx.ui.notify(`${id} 제거됨 (${saved.path})`, "info");

	// Remove this provider's default-effort entries from settings.json.
	const settings = readSettings();
	await cleanupEffortKeys(ctx, Object.keys(settings.modelThinkingLevels ?? {}).filter((k) => k.startsWith(`${id}/`)));
}

/** Parse a samplingParams JSON object; numbers/booleans/strings/null only. */
function parseSamplingParams(raw: string): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		throw new Error(`JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("samplingParams 는 JSON 객체여야 합니다.");
	for (const [k, v] of Object.entries(parsed)) {
		if (v !== null && !["number", "string", "boolean"].includes(typeof v)) throw new Error(`${k}: 숫자/문자열/불리언/null 만 허용됩니다.`);
	}
	return parsed as Record<string, unknown>;
}

async function bulkSamplingParamsFlow(ctx: ExtensionContext): Promise<void> {
	const file = loadModelsFile();
	const providers = Object.keys(file.providers).filter((id) => (file.providers[id].models ?? []).length > 0);
	if (!providers.length) {
		ctx.ui.notify("models.json 에 모델이 없습니다.", "info");
		return;
	}
	const ALL = "(모든 프로바이더)";
	const scope = await ctx.ui.select("대상 프로바이더", [ALL, ...providers, "← 취소"]);
	if (!scope || scope.startsWith("←")) return;
	const pattern = await ask(ctx, "모델 ID/이름 필터 (부분 일치, 대소문자 무시; 공백 = 전체)", "예: qwen3.8-27b", true);
	if (pattern === undefined) return;
	const targets = findModels(file, pattern, scope === ALL ? undefined : scope);
	if (!targets.length) {
		ctx.ui.notify(`"${pattern}" 에 맞는 모델이 없습니다.`, "warning");
		return;
	}
	const current = (r: { provider: string; id: string }) =>
		JSON.stringify(file.providers[r.provider].models!.find((m) => m.id === r.id)!["samplingParams"] ?? null);
	if (
		!(await ctx.ui.confirm(
			`대상 ${targets.length}개 모델`,
			targets.map((t) => `${t.provider}/${t.id}  ${current(t)}`).join("\n"),
		))
	)
		return;

	const raw = await ctx.ui.editor("samplingParams (JSON 객체)", JSON.stringify(QWEN_SAMPLING_PARAMS, null, 2));
	if (raw === undefined || !raw.trim()) return;
	const params = parseSamplingParams(raw);

	const modeLabel = await ctx.ui.select("적용 방식", [
		"교체 — samplingParams 를 입력한 값으로 통째로 바꿈",
		"병합 — 입력한 키만 덮어쓰고 나머지 유지",
	]);
	if (!modeLabel) return;
	const mode = modeLabel.startsWith("교체") ? "replace" : "merge";

	const changed = setSamplingParams(file, targets, params, mode);
	if (!changed) {
		ctx.ui.notify("이미 모두 같은 값입니다 — 변경 없음.", "info");
		return;
	}
	const { saved, restored } = await saveAndReload(ctx, file);
	if (restored) return;
	ctx.ui.notify(`${changed}개 모델 samplingParams 변경됨 (${saved.path} — 자동 백업 생성)`, "info");
}

// ────────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI): void {
	pi.registerCommand("models", {
		description: "models.json 인터랙티브 편집 (로컬 AI 프로바이더/모델 추가·제거)",
		handler: async (_args, ctx) => {
			settingsDirty = false;
			await runMenu(ctx, pi);
			if (settingsDirty) {
				// Make pi re-read settings.json so its in-memory per-model effort map
				// matches the file. Without this, switching to a model added here falls
				// back to defaultThinkingLevel, and pi's next save of modelThinkingLevels
				// (e.g. from /settings) would overwrite the keys written here.
				ctx.ui.notify("기본 effort 변경을 반영하려고 /reload 합니다.", "info");
				try {
					await ctx.reload();
				} catch (err) {
					ctx.ui.notify(`자동 /reload 실패 — 직접 /reload 하세요: ${err instanceof Error ? err.message : String(err)}`, "warning");
				}
				return; // reload is terminal for this handler
			}
		},
	});

	// Safety net for settings written while pi was running (e.g. by /models in
	// another session): on a model switch, apply settings.json's per-model effort
	// from disk. Session restores keep the level saved in the session.
	pi.on("model_select", (event) => {
		if (event.source === "restore") return;
		const level = diskModelThinkingLevel(event.model.provider, event.model.id);
		if (level && level !== pi.getThinkingLevel()) {
			pi.setThinkingLevel(level as ReturnType<ExtensionAPI["getThinkingLevel"]>);
		}
	});
}
