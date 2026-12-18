/**
 * /models — interactive models.json manager for local AI providers.
 *
 * Adds/removes providers and models in ~/.pi/agent/models.json:
 *  - endpoint URL -> fetches the model list (OpenAI-compatible /v1/models,
 *    LM Studio /api/v0/models, Ollama /api/tags)
 *  - multi-select which models to include
 *  - edit an existing model's settings (limits, sampling params, effort, raw JSON)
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
	replaceModel,
	ConcurrentModificationError,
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
	needsV1Suffix,
	storageBaseUrl,
	stripListingPath,
	suggestProviderId,
	type ApiKind,
	type DiscoveredModel,
} from "./discovery.ts";
import { showMultiSelect, type MultiSelectItem } from "./multiselect.ts";
import { MODEL_THINKING_LEVELS, levelsForModel, updateModelThinkingLevels, readSettings, type ModelThinkingLevel } from "./settings-json.ts";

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
	const m = v.match(/^(\d+(?:\.\d+)?)([km])?$/);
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
 * Ask for a default effort (settings.json modelThinkingLevels) for a batch of
 * models, one select each, then write all choices at once. `key` is exactly
 * `${provider}/${modelId}`; `current` pre-fills the prompt; `levels` limits
 * the choices to what the model supports.
 */
async function setEffortBatch(
	ctx: ExtensionContext,
	items: { key: string; label: string; current?: string; levels: readonly ModelThinkingLevel[] }[],
): Promise<void> {
	const changes: Record<string, string> = {};
	for (const item of items) {
		const level = await ctx.ui.select(
			`기본 effort — ${item.label}${item.current ? ` (현재: ${item.current})` : ""}`,
			[...item.levels],
		);
		if (level) changes[item.key] = level;
	}
	if (!Object.keys(changes).length) return;
	updateModelThinkingLevels(changes);
	settingsDirty = true;
	ctx.ui.notify(Object.entries(changes).map(([k, l]) => `${k} 기본 effort: ${l}`).join("\n"), "info");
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
	let saved: SaveResult;
	try {
		saved = saveModelsFile(file);
	} catch (err) {
		if (!(err instanceof ConcurrentModificationError)) throw err;
		const overwrite = await ctx.ui.confirm(
			"models.json 이 바뀌었습니다",
			"이 메뉴를 연 뒤 다른 pi 세션(또는 편집기)이 models.json 을 수정했습니다.\n" +
				"덮어쓰면 그 변경이 사라집니다(백업은 남음). No 를 누르면 이번 변경은 저장하지 않으니 메뉴에서 다시 실행하세요.\n덮어쓸까요?",
		);
		if (!overwrite) throw new Error("저장 취소 — models.json 이 다른 곳에서 바뀌었습니다. 다시 시도하세요.");
		saved = saveModelsFile(file, undefined, { force: true });
	}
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
					"✎ 모델 설정 수정 (context, maxTokens, 샘플링 파라미터, effort…)",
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
				} else if (choice.startsWith("✎ 모델 설정")) {
					await editModelFlow(ctx, pi);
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

/** contextWindow written for a new model when neither the user, discovery nor a preset set one ("128k"). */
const DEFAULT_CONTEXT_WINDOW = 131_072;

/** maxTokens written for a new model when neither the user, discovery nor a preset set one. */
const DEFAULT_MAX_TOKENS = 32_768;

/** Recommended Qwen thinking-mode sampling (also the default for the bulk editor). */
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

/**
 * Prompt for one model's metadata. Returns the entry, or null on cancel.
 * `explicit` (optional) collects the token fields the user actually typed, so
 * "same settings for all" can tell a typed limit from a discovered/default one.
 */
async function editMetadata(
	ctx: ExtensionContext,
	m: DiscoveredModel,
	existing: ModelEntry | undefined,
	explicit?: Set<string>,
): Promise<ModelEntry | null> {
	const entry: ModelEntry = existing ? { ...existing } : emptyEntryFromDiscovered(m);

	const name = await ask(ctx, `디스플레이 이름 (${entry.name ?? m.id})`, m.id);
	if (name !== undefined) entry.name = name;

	const ctxLabel = entry["contextWindow"] ? `현재: ${formatTokens(entry["contextWindow"])}` : `공백이면 기본 ${formatTokens(DEFAULT_CONTEXT_WINDOW)}`;
	const ctxWin = await ask(ctx, `컨텍스트 윈도우 (${ctxLabel} — 64k, 128k, 1m 입력 가능)`, formatTokens(entry["contextWindow"] ?? DEFAULT_CONTEXT_WINDOW));
	if (ctxWin !== undefined && ctxWin.trim()) {
		const n = parseTokens(ctxWin);
		if (Number.isFinite(n) && n > 0) {
			entry["contextWindow"] = n;
			explicit?.add("contextWindow");
		} else ctx.ui.notify(`"${ctxWin}" 을(를) 해석할 수 없습니다 — 무시합니다.`, "warning");
	}
	const maxTokLabel = entry["maxTokens"] ? `현재: ${formatTokens(entry["maxTokens"])}` : `공백이면 기본 ${formatTokens(DEFAULT_MAX_TOKENS)}`;
	const maxTok = await ask(ctx, `최대 출력 (${maxTokLabel} — 32k, 64k 입력 가능)`, formatTokens(entry["maxTokens"] ?? DEFAULT_MAX_TOKENS));
	if (maxTok !== undefined && maxTok.trim()) {
		const n = parseTokens(maxTok);
		if (Number.isFinite(n) && n > 0) {
			entry["maxTokens"] = n;
			explicit?.add("maxTokens");
		} else ctx.ui.notify(`"${maxTok}" 을(를) 해석할 수 없습니다 — 무시합니다.`, "warning");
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
	/** As stored in models.json (may be $ENV_VAR or !command). */
	apiKey: string;
	/** Resolved key actually sent for model discovery. */
	discoveryKey: string;
	provider: ProviderEntry; // existing entry or the new one being built
}

/**
 * Resolve a models.json apiKey the way pi does, for the discovery request only
 * (the stored value is never replaced): "!command" runs the command and uses
 * its stdout; "$VAR" / "${VAR}" read the environment; "$$" is a literal "$".
 */
async function resolveKeyForDiscovery(ctx: ExtensionContext, pi: ExtensionAPI, raw: string): Promise<string> {
	if (!raw) return "";
	if (raw.startsWith("!")) {
		try {
			const r = await pi.exec("sh", ["-c", raw.slice(1)], { timeout: 10_000 });
			if (r.code === 0 && r.stdout.trim()) return r.stdout.trim();
			ctx.ui.notify(`API 키 명령 실패 (exit ${r.code}) — 키 없이 목록을 조회합니다.`, "warning");
		} catch (err) {
			ctx.ui.notify(`API 키 명령 실패: ${err instanceof Error ? err.message : String(err)}`, "warning");
		}
		return "";
	}
	const missing: string[] = [];
	const value = raw.replace(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, braced?: string, bare?: string) => {
		if (match === "$$") return "$";
		const name = (braced ?? bare)!;
		const env = process.env[name];
		if (env === undefined) missing.push(name);
		return env ?? "";
	});
	if (missing.length) ctx.ui.notify(`환경 변수가 없습니다: ${missing.join(", ")} — 목록 조회가 실패할 수 있습니다.`, "warning");
	return value;
}

function providerApiKind(p: ProviderEntry): ApiKind {
	if (p.api === "anthropic-messages") return "anthropic";
	return "openai";
}

async function resolveTarget(ctx: ExtensionContext, pi: ExtensionAPI, file: ModelsFile, isNew: boolean): Promise<ProviderTarget | undefined> {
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
		return { id, kind: providerApiKind(file.providers[id]), baseUrl: file.providers[id].baseUrl ?? "", apiKey, discoveryKey: apiKey, provider: {} };
	}

	const kindLabel = await ctx.ui.select("API 타입", API_KINDS.map((k) => `${k.label} — ${k.description}`));
	if (!kindLabel) return undefined;
	const kind = API_KINDS.find((k) => kindLabel.startsWith(k.label))!.value;

	const baseUrl = await ask(ctx, "Base URL (스킴 포함, /models 없이)", kind === "ollama" ? "http://localhost:11434" : "http://localhost:1234/v1");
	if (!baseUrl) return undefined;
	// Users often paste the discovery URL (…/v1/models); pi needs the API root.
	let storedBase = storageBaseUrl(kind, baseUrl);
	try {
		if (!/^https?:$/.test(new URL(storedBase).protocol)) throw new Error("http(s) 가 아닙니다");
	} catch (err) {
		ctx.ui.notify(`baseUrl 형식이 아닙니다: ${storedBase} (${err instanceof Error ? err.message : String(err)})`, "error");
		return undefined;
	}
	// A generic OpenAI-compatible root usually ends in /v1, but not always
	// (…/v1beta/openai, …/api/paas/v4): only add it when the user agrees.
	if (kind === "openai" && needsV1Suffix(storedBase)) {
		if (await ctx.ui.confirm("/v1 붙이기", `${storedBase}\n\n버전 경로(/v1 등)가 없습니다. 끝에 /v1 을 붙일까요?\n(LM Studio·vLLM·llama.cpp 는 Yes, 이미 API 루트면 No)`)) {
			storedBase += "/v1";
		}
	}

	let apiKey = await askApiKey(ctx, kind);
	if (!apiKey) {
		if (await ctx.ui.confirm("API 키 없음", "키 없이 저장하면 /model 에 모델이 안 보일 수 있습니다. 더미 키를 쓸까요?")) {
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
	const discoveryKey = await resolveKeyForDiscovery(ctx, pi, apiKey);
	return { id: providerId, kind, baseUrl: storedBase, apiKey, discoveryKey, provider };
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
	const items: MultiSelectItem[] = discovered.map((m) => {
		const notes = [m.detail, m["contextWindow"] ? `${formatTokens(m["contextWindow"])} ctx` : undefined, existing.has(m.id) ? "이미 있음 (업데이트)" : undefined];
		const description = notes.filter(Boolean).join(" · ");
		return { value: m.id, label: m.name ?? m.id, description: description || undefined };
	});

	const result = await showMultiSelect(ctx, `모델 선택 — ${target.id} (발견 ${discovered.length}개)`, items);
	if (result.cancelled) return;
	const chosen = result.selected;
	if (!chosen.length) {
		ctx.ui.notify("모델을 선택하지 않았습니다 — 취소.", "info");
		return;
	}

	// Metadata: ask once and reuse, or ask per model.
	const reuse =
		chosen.length > 1 &&
		(await ctx.ui.confirm(
			"메타데이터 입력 방식",
			`${chosen.length}개 모델에 동일한 설정을 적용할까요? (No = 모델별로 개별 입력)\n` +
				"동일 설정이어도 context/maxTokens 는 직접 입력한 경우에만 공통 적용하고, 아니면 모델마다 발견된 값을 씁니다.",
		));
	const entries: ModelEntry[] = [];
	const explicit = new Set<string>();
	let template: ModelEntry | null = null;
	for (const id of chosen) {
		const m = discovered.find((d) => d.id === id)!;
		const prev = (file.providers[target.id]?.models ?? []).find((p) => p.id === id);
		if (reuse && template) {
			entries.push(entryFromTemplate(template, m, prev, explicit));
			continue;
		}
		explicit.clear(); // a cancelled template must not leave its typed limits behind
		const e = await editMetadata(ctx, m, prev, reuse ? explicit : undefined);
		if (!e) continue;
		if (reuse) template = e;
		entries.push(e);
	}
	if (!entries.length) {
		ctx.ui.notify("등록할 모델이 없습니다 — 취소.", "info");
		return;
	}

	// Install provider-level fields. A brand-new entry gets the full definition.
	// "Add provider" with an existing ID updates the provider to what was just
	// entered (the models were discovered there); "add to existing" only repairs
	// a stored discovery path (…/models).
	const existingProvider = file.providers[target.id] as (ProviderEntry & Record<string, unknown>) | undefined;
	if (!existingProvider) {
		file.providers[target.id] = { ...providerToInstall };
	} else {
		const changes: string[] = [];
		for (const [key, value] of Object.entries(providerToInstall)) {
			if (value === undefined || existingProvider[key] === value) continue;
			changes.push(key === "apiKey" ? "apiKey: 새로 입력한 값으로 교체" : `${key}: ${String(existingProvider[key] ?? "(없음)")} → ${String(value)}`);
			existingProvider[key] = value;
		}
		if (!providerToInstall.baseUrl && existingProvider.baseUrl) {
			const fixed = stripListingPath(existingProvider.baseUrl);
			if (fixed !== existingProvider.baseUrl) {
				changes.push(`baseUrl: ${existingProvider.baseUrl} → ${fixed} (목록 조회 경로 제거)`);
				existingProvider.baseUrl = fixed;
			}
		}
		if (changes.length) ctx.ui.notify(`${target.id} 프로바이더 설정 변경:\n${changes.join("\n")}`, "warning");
	}
	upsertModels(file, target.id, entries);

	const { saved, restored } = await saveAndReload(ctx, file);
	if (restored) return;
	ctx.ui.notify(`models.json 저장됨: ${target.id} ${entries.length}개 모델 (${saved.path} — 자동 백업 생성)`, "info");

	// Offer a default effort (settings.json modelThinkingLevels) for newly added models.
	const fresh = entries.filter((e) => !existing.has(e.id));
	if (fresh.length && (await confirm(ctx, "기본 effort 지정", `${fresh.length}개 새 모델에 기본 effort(생각 레벨)를 settings.json 에 저장할까요?`))) {
		const settings = readSettings();
		await setEffortBatch(
			ctx,
			fresh.map((e) => ({
				key: `${target.id}/${e.id}`,
				label: e.id,
				current: settings.modelThinkingLevels?.[`${target.id}/${e.id}`],
				levels: levelsForModel(e),
			})),
		);
	}

	// Offer an immediate switch to the first model actually saved.
	const firstId = entries[0].id;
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

/** Fields "same settings for all" copies from the first model to the rest. */
const SHARED_FIELDS = ["reasoning", "thinkingLevelMap", "compat", "samplingParams", "samplingParamsByThinkingLevel"] as const;

/**
 * Build the entry for a further model in "same settings" mode: start from the
 * model's own entry (existing, or discovered) so its name, limits and other
 * fields stay its own, then copy the shared settings. contextWindow/maxTokens
 * come from the template only when the user typed them, or the model has none.
 */
export function entryFromTemplate(template: ModelEntry, m: DiscoveredModel, prev: ModelEntry | undefined, explicit: ReadonlySet<string>): ModelEntry {
	const e: ModelEntry = prev ? structuredClone(prev) : emptyEntryFromDiscovered(m);
	for (const key of SHARED_FIELDS) {
		if (template[key] === undefined) delete e[key];
		else (e as Record<string, unknown>)[key] = structuredClone(template[key]);
	}
	// Vision: what the server reported for this model, else the shared answer.
	e.input = m.inputKnown ? [...m.input] : [...(template.input ?? ["text"])];
	for (const key of ["contextWindow", "maxTokens"] as const) {
		if (explicit.has(key) || e[key] === undefined) e[key] = template[key];
	}
	return e;
}

async function addProviderFlow(ctx: ExtensionContext, pi: ExtensionAPI): Promise<void> {
	const file = loadModelsFile();
	const target = await resolveTarget(ctx, pi, file, true);
	if (!target) return;
	if (file.providers[target.id]) {
		if (!(await confirm(ctx, "이미 존재하는 Provider ID", `${target.id} 이(가) 이미 있습니다. 메타/모델을 업데이트하고 계속할까요?`))) return;
	}
	const discovered = await discoverOrManual(ctx, target.kind, target.baseUrl, target.discoveryKey);
	await applyModelsToProvider(ctx, pi, file, target, discovered, target.provider);
}

async function addModelsToExistingFlow(ctx: ExtensionContext, pi: ExtensionAPI): Promise<void> {
	const file = loadModelsFile();
	const target = await resolveTarget(ctx, pi, file, false);
	if (!target) return;
	const discovered = await discoverOrManual(ctx, target.kind, target.baseUrl, target.discoveryKey);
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
// Edit one model's settings
// ────────────────────────────────────────────────────────────────

const json = (v: unknown): string => (v === undefined ? "(없음)" : JSON.stringify(v));

/** Parse `{ level: { param: value } }` for samplingParamsByThinkingLevel. */
function parseSamplingByLevel(raw: string): Record<string, Record<string, unknown>> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		throw new Error(`JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("JSON 객체여야 합니다 (예: {\"off\": {\"temperature\": 0.7}}).");
	const out: Record<string, Record<string, unknown>> = {};
	for (const [level, params] of Object.entries(parsed)) {
		if (!(MODEL_THINKING_LEVELS as readonly string[]).includes(level)) throw new Error(`알 수 없는 레벨: ${level} (${MODEL_THINKING_LEVELS.join(", ")})`);
		out[level] = parseSamplingParams(JSON.stringify(params));
	}
	return out;
}

/** Check a hand-edited model entry enough that pi will not reject the whole file over it. */
function validateEntry(e: Record<string, unknown>, id: string): ModelEntry {
	if (e.id !== id) throw new Error(`id 는 바꿀 수 없습니다 ("${id}"). 다른 id 가 필요하면 모델을 새로 추가하세요.`);
	for (const key of ["contextWindow", "maxTokens"]) {
		if (e[key] !== undefined && (typeof e[key] !== "number" || !Number.isFinite(e[key]) || (e[key] as number) <= 0)) throw new Error(`${key} 는 양수여야 합니다.`);
	}
	if (e.input !== undefined && (!Array.isArray(e.input) || !e.input.every((x) => x === "text" || x === "image"))) {
		throw new Error(`input 은 ["text"] 또는 ["text", "image"] 여야 합니다.`);
	}
	if (e.reasoning !== undefined && typeof e.reasoning !== "boolean") throw new Error("reasoning 은 true/false 여야 합니다.");
	if (e.samplingParams !== undefined) parseSamplingParams(JSON.stringify(e.samplingParams));
	if (e.samplingParamsByThinkingLevel !== undefined) parseSamplingByLevel(JSON.stringify(e.samplingParamsByThinkingLevel));
	return e as ModelEntry;
}

/**
 * Edit one existing model: name, limits, vision, reasoning/preset, sampling
 * parameters, per-level sampling, default effort, or the raw JSON entry.
 * Changes are staged and written together on "저장".
 */
async function editModelFlow(ctx: ExtensionContext, pi: ExtensionAPI): Promise<void> {
	const file = loadModelsFile();
	const providers = Object.keys(file.providers).filter((id) => (file.providers[id].models ?? []).length > 0);
	if (!providers.length) {
		ctx.ui.notify("models.json 에 모델이 없습니다.", "info");
		return;
	}
	const providerId = await ctx.ui.select("프로바이더 선택", [...providers, "← 취소"]);
	if (!providerId || providerId.startsWith("←")) return;
	const models = file.providers[providerId].models!;
	const labels = models.map((m) => `${m.id}  (ctx ${formatTokens(m["contextWindow"])}, max ${formatTokens(m["maxTokens"])})`);
	const picked = await ctx.ui.select(`모델 선택 — ${providerId}`, [...labels, "← 취소"]);
	const index = picked ? labels.indexOf(picked) : -1;
	if (index < 0) return;

	const original = models[index];
	let entry: ModelEntry = structuredClone(original);
	const effortKey = `${providerId}/${original.id}`;
	const effortBefore = readSettings().modelThinkingLevels?.[effortKey];
	let effort: string | undefined = effortBefore;
	const dirty = () => JSON.stringify(entry) !== JSON.stringify(original) || effort !== effortBefore;

	for (;;) {
		const actions: Array<[string, () => Promise<void>]> = [
			[`이름: ${entry.name ?? entry.id}`, async () => {
				const v = await ask(ctx, "디스플레이 이름 (공백이면 유지)", entry.name ?? entry.id);
				if (v) entry.name = v;
			}],
			[`컨텍스트 윈도우: ${formatTokens(entry["contextWindow"])}`, async () => {
				const v = await ask(ctx, `컨텍스트 윈도우 (현재 ${formatTokens(entry["contextWindow"])} — 64k, 128k, 1m, 숫자)`, formatTokens(entry["contextWindow"]));
				if (!v) return;
				const n = parseTokens(v);
				if (Number.isFinite(n) && n > 0) entry["contextWindow"] = n;
				else ctx.ui.notify(`"${v}" 을(를) 해석할 수 없습니다.`, "warning");
			}],
			[`최대 출력 (maxTokens): ${formatTokens(entry["maxTokens"])}`, async () => {
				const v = await ask(ctx, `최대 출력 (현재 ${formatTokens(entry["maxTokens"])} — 32k, 64k, 숫자)`, formatTokens(entry["maxTokens"]));
				if (!v) return;
				const n = parseTokens(v);
				if (Number.isFinite(n) && n > 0) entry["maxTokens"] = n;
				else ctx.ui.notify(`"${v}" 을(를) 해석할 수 없습니다.`, "warning");
			}],
			[`비전 입력: ${(entry.input ?? []).includes("image") ? "켜짐" : "꺼짐"} (전환)`, async () => {
				entry.input = (entry.input ?? []).includes("image") ? ["text"] : ["text", "image"];
			}],
			[`reasoning: ${entry.reasoning ? "true" : "false"} (전환)`, async () => {
				if (entry.reasoning) {
					if (!(await ctx.ui.confirm("reasoning 끄기", "compat/thinkingLevelMap/모드별 샘플링도 함께 지웁니다. 계속할까요?"))) return;
					entry.reasoning = false;
					clearPresetFields(entry);
				} else {
					entry.reasoning = true;
				}
			}],
			[`호환 템플릿 적용 (현재 compat: ${json(entry.compat)})`, async () => {
				const label = await ctx.ui.select("호환 템플릿 — 프리셋이 compat/thinkingLevelMap/samplingParams 를 덮어씁니다", COMPAT_OPTIONS.map((o) => o.label));
				const opt = COMPAT_OPTIONS.find((o) => o.label === label);
				if (!opt) return;
				if (opt.value === "none") clearPresetFields(entry);
				else opt.apply(entry);
			}],
			[`samplingParams: ${json(entry["samplingParams"])}`, async () => {
				const raw = await ctx.ui.editor(
					"samplingParams (JSON 객체; temperature, top_p, top_k, min_p, presence_penalty, repetition_penalty … / {} = 삭제)",
					JSON.stringify(entry["samplingParams"] ?? {}, null, 2),
				);
				if (raw === undefined || !raw.trim()) return;
				const params = parseSamplingParams(raw);
				if (Object.keys(params).length) entry["samplingParams"] = params;
				else delete entry["samplingParams"];
			}],
			[`모드별 samplingParams: ${json(entry["samplingParamsByThinkingLevel"])}`, async () => {
				const raw = await ctx.ui.editor(
					"samplingParamsByThinkingLevel (JSON; 레벨별로 samplingParams 위에 덮어씀 / {} = 삭제)",
					JSON.stringify(entry["samplingParamsByThinkingLevel"] ?? {}, null, 2),
				);
				if (raw === undefined || !raw.trim()) return;
				const byLevel = parseSamplingByLevel(raw);
				if (Object.keys(byLevel).length) entry["samplingParamsByThinkingLevel"] = byLevel;
				else delete entry["samplingParamsByThinkingLevel"];
			}],
			[`기본 effort (settings.json): ${effort ?? "(없음)"}`, async () => {
				const UNSET = "(설정 해제 — defaultThinkingLevel 사용)";
				const v = await ctx.ui.select(`기본 effort — ${effortKey}`, [...levelsForModel(entry), UNSET]);
				if (!v) return;
				effort = v === UNSET ? undefined : v;
			}],
			["{ } JSON 직접 편집 (다른 필드: headers, cost, compat …)", async () => {
				const raw = await ctx.ui.editor(`${original.id} 모델 항목 (JSON)`, JSON.stringify(entry, null, 2));
				if (raw === undefined || !raw.trim()) return;
				let parsed: unknown;
				try {
					parsed = JSON.parse(raw);
				} catch (err) {
					throw new Error(`JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`);
				}
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("JSON 객체여야 합니다.");
				entry = validateEntry(parsed as Record<string, unknown>, original.id);
			}],
		];
		const SAVE = dirty() ? "💾 저장" : "💾 저장 (변경 없음)";
		const CANCEL = "✕ 취소";
		const choice = await ctx.ui.select(`모델 설정 — ${effortKey}${dirty() ? "  •수정됨" : ""}`, [...actions.map(([l]) => l), SAVE, CANCEL]);

		if (!choice || choice === CANCEL) {
			if (dirty() && !(await ctx.ui.confirm("변경 버리기", "저장하지 않은 변경이 있습니다. 버릴까요?"))) continue;
			return;
		}
		if (choice === SAVE) break;
		const action = actions.find(([l]) => l === choice);
		try {
			await action?.[1]();
		} catch (err) {
			ctx.ui.notify(`오류: ${err instanceof Error ? err.message : String(err)}`, "error");
		}
	}

	if (!dirty()) {
		ctx.ui.notify("변경 없음.", "info");
		return;
	}
	if ((entry["maxTokens"] ?? 0) > (entry["contextWindow"] ?? Infinity)) {
		if (!(await ctx.ui.confirm("maxTokens > context", `maxTokens(${formatTokens(entry["maxTokens"])})가 컨텍스트(${formatTokens(entry["contextWindow"])})보다 큽니다. 그래도 저장할까요?`))) return;
	}

	if (JSON.stringify(entry) !== JSON.stringify(original)) {
		replaceModel(file, providerId, entry);
		const { saved, restored } = await saveAndReload(ctx, file);
		if (restored) return;
		ctx.ui.notify(`${effortKey} 설정 저장됨 (${saved.path} — 자동 백업 생성)`, "info");
	}
	if (effort !== effortBefore) {
		updateModelThinkingLevels({ [effortKey]: effort });
		settingsDirty = true;
		ctx.ui.notify(`${effortKey} 기본 effort: ${effort ?? "(해제)"}`, "info");
	}

	// The running session keeps its own copy of the model: re-select it so new
	// limits/sampling take effect now instead of after the next /model.
	if (ctx.model?.provider === providerId && ctx.model.id === original.id) {
		const fresh = ctx.modelRegistry.find(providerId, original.id);
		if (fresh && (await ctx.ui.confirm("현재 모델에 적용", `${effortKey} 는 지금 세션의 모델입니다. 바뀐 설정을 바로 적용할까요?`))) {
			const ok = await pi.setModel(fresh);
			ctx.ui.notify(ok ? "현재 세션에 적용했습니다." : "적용 실패 — /model 로 다시 선택하세요.", ok ? "info" : "error");
		}
	}
}

// ────────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI): void {
	pi.registerCommand("models", {
		description: "models.json 인터랙티브 편집 (로컬 AI 프로바이더/모델 추가·수정·제거)",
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
