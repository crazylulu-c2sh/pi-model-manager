/**
 * Reusable multi-select list for ctx.ui.custom().
 *
 * ↑/↓ (or j/k) move the cursor, Space toggles, Enter confirms, Esc cancels,
 * PgUp/PgDown page, a / x check / uncheck every *shown* item.
 * "/" enters filter mode: typed text goes to the filter (j/k/a/x included),
 * Enter keeps the filter and leaves the mode, Esc clears it.
 */
import { Key, KeybindingsManager, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";

export interface MultiSelectItem {
	value: string;
	label: string;
	description?: string;
}

export interface MultiSelectResult {
	/** Values of the items that were checked when Enter was pressed. */
	selected: string[];
	/** True when the user cancelled (Esc). */
	cancelled: boolean;
}

export function showMultiSelect(
	ctx: { ui: { custom: (factory: any) => Promise<MultiSelectResult> } },
	title: string,
	items: MultiSelectItem[],
	preselected: ReadonlySet<string> = new Set(),
): Promise<MultiSelectResult> {
	return ctx.ui.custom((_tui: any, theme: Theme, kb: KeybindingsManager, done: (r: MultiSelectResult) => void) => {
		let cursor = 0;
		const checked = new Set(items.map((i) => i.value).filter((v) => preselected.has(v)));
		let filter = "";
		let filtering = false;
		let filtered = recompute();
		const maxVisible = 12;

		function recompute() {
			const f = filter.toLowerCase();
			return items.filter((i) => i.label.toLowerCase().includes(f) || i.value.toLowerCase().includes(f));
		}

		const setFilter = (next: string) => {
			filter = next;
			filtered = recompute();
			cursor = Math.min(cursor, Math.max(0, filtered.length - 1));
		};

		const render = (width: number): string[] => {
			const lines: string[] = [];
			lines.push(theme.fg("accent", theme.bold(title)));
			lines.push("");

			if (filtered.length === 0) {
				lines.push(theme.fg("warning", "  (조건에 맞는 항목이 없습니다)"));
			} else {
				const start = Math.min(Math.max(0, cursor - maxVisible + 1), Math.max(0, filtered.length - maxVisible));
				for (let i = start; i < Math.min(filtered.length, start + maxVisible); i++) {
					const item = filtered[i];
					const mark = checked.has(item.value) ? theme.fg("accent", theme.bold("[x]")) : theme.fg("dim", "[ ]");
					const cursorMark = i === cursor ? theme.fg("accent", "▶ ") : "  ";
					const primary = truncateToWidth(item.label, Math.max(8, width - 8 - (item.description ? 30 : 0)));
					const desc = item.description ? theme.fg("dim", truncateToWidth(item.description, Math.max(0, width - 8 - visibleWidth(primary) - 2))) : "";
					lines.push(`${cursorMark}${mark} ${primary}${desc ? `  ${desc}` : ""}`);
				}
				if (filtered.length > maxVisible) lines.push(theme.fg("dim", `  … ${filtered.length}개 중 ${cursor + 1}번째`));
			}
			lines.push("");
			if (filtering) {
				lines.push(theme.fg("accent", `필터: ${filter}▏`) + theme.fg("dim", "  (enter 적용 · esc 지우기 · ↑↓ 이동 · space 선택)"));
			} else {
				if (filter) lines.push(theme.fg("muted", `필터: "${filter}" (/ 로 수정)`));
				lines.push(
					theme.fg("dim", `↑↓/jk 이동 · space 선택 · a/x 보이는 항목 전체 선택/해제 · / 필터 · enter 확정 · esc 취소  (${checked.size}개 선택)`),
				);
			}
			return lines;
		};

		const move = (delta: number) => {
			if (filtered.length === 0) return;
			cursor = Math.min(Math.max(0, cursor + delta), filtered.length - 1);
		};

		const toggle = () => {
			const item = filtered[cursor];
			if (!item) return;
			if (checked.has(item.value)) checked.delete(item.value);
			else checked.add(item.value);
		};

		const isPrintable = (data: string) => data.length > 0 && !/[\x00-\x1f\x7f]/.test(data);

		const handleInput = (data: string) => {
			// Keys that work the same in both modes.
			if (kb.matches(data, "tui.select.up") || matchesKey(data, Key.up)) return move(-1);
			if (kb.matches(data, "tui.select.down") || matchesKey(data, Key.down)) return move(1);
			if (kb.matches(data, "tui.select.pageUp") || matchesKey(data, Key.pageUp)) return move(-maxVisible);
			if (kb.matches(data, "tui.select.pageDown") || matchesKey(data, Key.pageDown)) return move(maxVisible);
			if (matchesKey(data, Key.space)) return toggle();

			if (filtering) {
				if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) filtering = false;
				else if (matchesKey(data, Key.escape) || matchesKey(data, Key.esc)) {
					filtering = false;
					setFilter("");
				} else if (matchesKey(data, Key.backspace)) setFilter(filter.slice(0, -1));
				else if (isPrintable(data)) setFilter(filter + data);
				return;
			}

			if (data === "k") move(-1);
			else if (data === "j") move(1);
			else if (data === "a") filtered.forEach((i) => checked.add(i.value));
			else if (data === "x") filtered.forEach((i) => checked.delete(i.value));
			else if (data === "/") filtering = true;
			else if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
				done({ selected: items.filter((i) => checked.has(i.value)).map((i) => i.value), cancelled: false });
			} else if (matchesKey(data, Key.escape) || matchesKey(data, Key.esc)) {
				done({ selected: [], cancelled: true });
			}
		};

		return {
			capturesViewportInput: true,
			render,
			invalidate() {
				// stateless per render
			},
			handleInput,
		};
	});
}
