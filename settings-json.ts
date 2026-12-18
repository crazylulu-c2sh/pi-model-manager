/**
 * Safe reader/writer for ~/.pi/agent/settings.json — currently used only for
 * the per-model default effort map (settings.modelThinkingLevels).
 *
 * Same safety rules as models-json: timestamped backups (last 5 kept) and an
 * atomic write through a temp file. The rest of the settings file is always
 * preserved verbatim.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export type ModelThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const MODEL_THINKING_LEVELS: readonly ModelThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

export type SettingsJson = {
	modelThinkingLevels?: Record<string, string>;
	defaultProvider?: string;
	defaultModel?: string;
} & Record<string, unknown>;

/** Agent-directory (global) settings path — same directory pi and models.json use. */
export function settingsFile(): string {
	return path.join(getAgentDir(), "settings.json");
}

/**
 * Read settings.json. A missing file is an empty object; anything else that
 * fails (bad JSON, permissions) throws — returning `{}` there would make the
 * next write replace the whole settings file with just our one field.
 */
export function readSettings(): SettingsJson {
	let raw: string;
	try {
		raw = fs.readFileSync(settingsFile(), "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw err;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
	} catch (err) {
		throw new Error(`settings.json 파싱 실패 — 수정하지 않습니다: ${String(err)}\n${settingsFile()}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`settings.json 최상위가 객체가 아닙니다 — 수정하지 않습니다: ${settingsFile()}`);
	}
	return parsed as SettingsJson;
}

function writeSettings(json: SettingsJson): void {
	const target = settingsFile();
	fs.mkdirSync(path.dirname(target), { recursive: true });
	const text = JSON.stringify(json, null, 2) + "\n";
	JSON.parse(text);
	const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
	fs.writeFileSync(tmp, text, "utf8");
	try {
		fs.renameSync(tmp, target);
	} catch (err) {
		try {
			fs.rmSync(tmp);
		} catch {
			/* ignore */
		}
		throw err;
	}
}

function backupSettings(): void {
	const target = settingsFile();
	if (!fs.existsSync(target)) return;
	const now = new Date();
	const pad = (n: number): string => String(n).padStart(2, "0");
	const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
	const copy = `${target}.bak-${stamp}`;
	if (!fs.existsSync(copy)) fs.copyFileSync(target, copy);
	// Keep the five most recent timestamped backups (other backup names are left alone).
	const stale = fs
		.readdirSync(path.dirname(target))
		.filter((f) => /^settings\.json\.bak-\d{8}-\d{4}$/.test(f) && f !== path.basename(copy))
		.sort();
	for (const name of stale.slice(0, Math.max(0, stale.length - 4))) {
		try {
			fs.rmSync(path.join(path.dirname(target), name));
		} catch {
			/* best effort */
		}
	}
}

/**
 * Apply several default-effort changes in one read/backup/write.
 * Keys are exactly `${provider}/${modelId}`; a value of undefined clears the key.
 */
export function updateModelThinkingLevels(changes: Record<string, string | undefined>): void {
	const json = readSettings(); // throws before any write if settings.json is unreadable
	const levels = json.modelThinkingLevels ? { ...json.modelThinkingLevels } : {};
	for (const [key, level] of Object.entries(changes)) {
		if (level === undefined || level === null) delete levels[key];
		else levels[key] = level;
	}
	if (Object.keys(levels).length > 0) json.modelThinkingLevels = levels;
	else delete json.modelThinkingLevels;
	backupSettings();
	writeSettings(json);
}

/**
 * Levels pi will actually use for a model (same rule as pi-ai's
 * getSupportedThinkingLevels): a non-reasoning model only has "off"; a level
 * mapped to null is hidden; xhigh and max exist only when explicitly mapped.
 */
export function levelsForModel(entry: { reasoning?: boolean; thinkingLevelMap?: Record<string, string | null> }): ModelThinkingLevel[] {
	if (!entry.reasoning) return ["off"];
	const map = entry.thinkingLevelMap;
	return MODEL_THINKING_LEVELS.filter((l) => {
		const mapped = map?.[l];
		if (mapped === null) return false;
		if (l === "xhigh" || l === "max") return mapped !== undefined;
		return true;
	});
}

/** Set (or clear, when level is undefined) the default effort for one model. */
export function setModelThinkingLevel(provider: string, modelId: string, level: string | undefined): void {
	updateModelThinkingLevels({ [`${provider}/${modelId}`]: level });
}
