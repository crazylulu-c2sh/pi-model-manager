/**
 * Safe read/write layer for ~/.pi/agent/models.json.
 *
 * Rules:
 * - Never rewrite the whole file from scratch: we load, merge, and write back.
 * - Every save creates a timestamped backup first (models.json.bak-YYYYMMDD-HHMM),
 *   keeping only the most recent 5 (matches the existing .bak convention).
 * - Writes are atomic (temp file + rename) and validated by re-parsing.
 */
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync, readdirSync, unlinkSync } from "node:fs";
import { basename, dirname } from "node:path";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface ModelEntry {
	id: string;
	name?: string;
	api?: string;
	baseUrl?: string;
	reasoning?: boolean;
	["thinkingLevelMap"]?: Record<string, string | null>;
	input?: Array<"text" | "image">;
	cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
	["contextWindow"]?: number;
	["maxTokens"]?: number;
	["samplingParams"]?: Record<string, unknown>;
	headers?: Record<string, string>;
	compat?: Record<string, unknown>;
	/** Preserve any unknown fields we do not model explicitly. */
	[key: string]: unknown;
}

export interface ProviderEntry {
	name?: string;
	baseUrl?: string;
	apiKey?: string;
	api?: string;
	headers?: Record<string, string>;
	authHeader?: boolean;
	compat?: Record<string, unknown>;
	models?: ModelEntry[];
	modelOverrides?: Record<string, unknown>;
}

export interface ModelsFile {
	["$schema"]?: string;
	providers: Record<string, ProviderEntry>;
	[key: string]: unknown;
}

export const modelsJsonPath = (): string => join(getAgentDir(), "models.json");

/**
 * Disk text each loaded ModelsFile was parsed from (null = file was absent).
 * saveModelsFile compares it with the disk before writing, so a change another
 * pi session made while a /models flow was open is not silently overwritten.
 */
const loadedText = new WeakMap<ModelsFile, string | null>();

/** Thrown by saveModelsFile when models.json changed on disk since it was loaded. */
export class ConcurrentModificationError extends Error {
	constructor(filePath: string) {
		super(`models.json 이 읽은 뒤에 다른 곳에서 바뀌었습니다: ${filePath}`);
		this.name = "ConcurrentModificationError";
	}
}

function readDiskText(filePath: string): string | null {
	return existsSync(filePath) ? readFileSync(filePath, "utf8") : null;
}

export function loadModelsFile(filePath = modelsJsonPath()): ModelsFile {
	const text = readDiskText(filePath);
	if (text === null) {
		const empty: ModelsFile = { providers: {} };
		loadedText.set(empty, null);
		return empty;
	}
	// pi strips a UTF-8 BOM before parsing; do the same so we never reject a file pi accepts.
	const raw = text.replace(/^\uFEFF/, "");
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		throw new Error(`models.json 파싱 실패: ${String(err)}\n${filePath}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`models.json 최상위가 객체가 아닙니다: ${filePath}`);
	}
	const obj = parsed as Record<string, unknown>;
	if (obj.providers !== undefined && (typeof obj.providers !== "object" || obj.providers === null || Array.isArray(obj.providers))) {
		throw new Error(`models.json 의 providers 가 객체가 아닙니다: ${filePath}`);
	}
	const file: ModelsFile = {
		...obj,
		providers: (obj.providers ?? {}) as Record<string, ProviderEntry>,
	};
	loadedText.set(file, text);
	return file;
}

const KEEP_BACKUPS = 5;

function timestamp(): string {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function pruneBackups(filePath: string): void {
	const dir = dirname(filePath);
	const prefix = `${basename(filePath)}.bak-`;
	const backups = readdirSync(dir)
		.filter((f) => f.startsWith(prefix) && /^\d{8}-\d{6}(?:-\d+)?$/.test(f.slice(prefix.length)))
		.sort()
		.reverse(); // newest first
	for (const f of backups.slice(KEEP_BACKUPS)) {
		try {
			unlinkSync(join(dir, f));
		} catch {
			// ignore
		}
	}
}

const CLEARABLE_MODEL_FIELDS = ["thinkingLevelMap", "compat", "samplingParamsByThinkingLevel"] as const;

/**
 * Merge model entries into a provider: entries whose id matches an existing
 * entry are replaced field-by-field (existing fields not in `entry` are kept),
 * new ids are appended. All other providers and top-level fields are untouched.
 */
export function upsertModels(file: ModelsFile, providerId: string, entries: ModelEntry[]): void {
	const provider = file.providers[providerId] ?? {};
	const existing = new Map((provider.models ?? []).map((m) => [m.id, m]));
	for (const entry of entries) {
		const prev = existing.get(entry.id);
		if (prev) {
			// Field-by-field: replace only the fields we set, keep the rest.
			for (const [key, value] of Object.entries(entry)) {
				if (value !== undefined) prev[key] = value;
			}
			// The metadata editor clears these when reasoning/compat is turned off;
			// an absent key means "remove", otherwise the old value would linger.
			for (const key of CLEARABLE_MODEL_FIELDS) {
				if (!(key in entry) || entry[key] === undefined) delete prev[key];
			}
		} else {
			existing.set(entry.id, { ...entry });
		}
	}
	provider.models = [...existing.values()];
	file.providers[providerId] = provider;
}

/** Replace one model entry wholesale (the model editor owns every field). Returns false when absent. */
export function replaceModel(file: ModelsFile, providerId: string, entry: ModelEntry): boolean {
	const models = file.providers[providerId]?.models;
	const i = models?.findIndex((m) => m.id === entry.id) ?? -1;
	if (!models || i < 0) return false;
	models[i] = entry;
	return true;
}

export function removeModels(file: ModelsFile, providerId: string, ids: Set<string>): void {
	const provider = file.providers[providerId];
	if (!provider?.models) return;
	provider.models = provider.models.filter((m) => !ids.has(m.id));
	if (provider.models.length === 0) delete provider.models;
}

export function removeProvider(file: ModelsFile, providerId: string): void {
	// `providers` stays as an (possibly empty) object: it is required by pi's schema.
	delete file.providers[providerId];
}

export interface ModelRef {
	provider: string;
	id: string;
}

/** Models whose id or name contains `pattern` (case-insensitive), optionally in one provider. */
export function findModels(file: ModelsFile, pattern: string, providerId?: string): ModelRef[] {
	const needle = pattern.trim().toLowerCase();
	const out: ModelRef[] = [];
	for (const [provider, entry] of Object.entries(file.providers)) {
		if (providerId && provider !== providerId) continue;
		for (const m of entry.models ?? []) {
			if (!needle || m.id.toLowerCase().includes(needle) || (m.name ?? "").toLowerCase().includes(needle)) {
				out.push({ provider, id: m.id });
			}
		}
	}
	return out;
}

/**
 * Set samplingParams on the given models. "replace" makes the object exactly
 * `params`; "merge" overwrites only the keys in `params` and keeps the rest.
 * Returns how many models actually changed.
 */
export function setSamplingParams(
	file: ModelsFile,
	targets: ModelRef[],
	params: Record<string, unknown>,
	mode: "replace" | "merge",
): number {
	let changed = 0;
	for (const t of targets) {
		const model = file.providers[t.provider]?.models?.find((m) => m.id === t.id);
		if (!model) continue;
		const prev = (model["samplingParams"] ?? {}) as Record<string, unknown>;
		const next = mode === "replace" ? { ...params } : { ...prev, ...params };
		if (JSON.stringify(prev) === JSON.stringify(next)) continue;
		model["samplingParams"] = next;
		changed++;
	}
	return changed;
}

export interface SaveResult {
	path: string;
	/** Backup of the previous file, or undefined when there was none. */
	backup?: string;
}

function uniqueBackupPath(filePath: string): string {
	const base = `${filePath}.bak-${timestamp()}`;
	if (!existsSync(base)) return base;
	for (let n = 2; ; n++) {
		const candidate = `${base}-${n}`;
		if (!existsSync(candidate)) return candidate;
	}
}

/**
 * Write the file atomically, creating a timestamped backup first.
 *
 * The live file is never moved away: the new content goes to a temp file, the
 * current file is *copied* to the backup, and only then is the temp file
 * renamed over it. A running pi (or another session) that reloads mid-save
 * therefore sees either the old or the new file — never a missing one, which
 * pi silently treats as "no custom models".
 */
export function saveModelsFile(file: ModelsFile, filePath = modelsJsonPath(), opts: { force?: boolean } = {}): SaveResult {
	if (!opts.force && loadedText.has(file) && loadedText.get(file) !== readDiskText(filePath)) {
		throw new ConcurrentModificationError(filePath);
	}
	const json = JSON.stringify(file, null, 2) + "\n";
	JSON.parse(json); // validate before touching anything
	const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
	writeFileSync(tmp, json, "utf8");
	let backup: string | undefined;
	try {
		if (existsSync(filePath)) {
			backup = uniqueBackupPath(filePath);
			copyFileSync(filePath, backup);
		}
		renameSync(tmp, filePath);
	} catch (err) {
		try {
			unlinkSync(tmp);
		} catch {
			// ignore
		}
		throw err;
	}
	if (backup) pruneBackups(filePath);
	loadedText.set(file, json); // further saves of the same object compare against what we wrote
	return { path: filePath, backup };
}

/** Put a backup made by saveModelsFile back in place (atomically). */
export function restoreModelsBackup(backup: string, filePath = modelsJsonPath()): void {
	const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
	copyFileSync(backup, tmp);
	renameSync(tmp, filePath);
}
