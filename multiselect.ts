/**
 * Reusable multi-select list for ctx.ui.custom().
 *
 * ↑/↓ (or j/k) move the cursor, Space toggles, Enter confirms, Esc cancels,
 * PgUp/PgDown page, / starts a filter prefix.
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
		let filtered = recompute();
		const maxVisible = Math.max(4, Math.min(12, Math.min(18, 1 + 100 - Math.max(title.length, 20))));

		function recompute() {
			const f = filter.toLowerCase();
			return items.filter((i) => i.label.toLowerCase().includes(f) || i.value.toLowerCase().includes(f));
		}

		const render = (width: number): string[] => {
			const lines: string[] = [];
			lines.push(theme.fg("accent", theme.bold(title)));
			lines.push("");

			if (filtered.length === 0) {
				lines.push(theme.fg("warning", "  (조건에 맞는 항목이 없습니다)"));
			} else {
				const view = Math.max(1, maxVisible);
				const start = Math.min(Math.max(0, cursor - view + 1), Math.max(0, filtered.length - view));
				for (let i = start; i < Math.min(filtered.length, start + view); i++) {
					const item = filtered[i];
					const mark = checked.has(item.value) ? theme.fg("accent", theme.bold("[x]")) : theme.fg("dim", "[ ]");
					const cursorMark = i === cursor ? theme.fg("accent", "▶ ") : "  ";
					const primary = truncateToWidth(item.label, Math.max(8, width - 8 - (item.description ? 30 : 0)));
					const desc = item.description ? theme.fg("dim", truncateToWidth(item.description, Math.max(0, width - 8 - visibleWidth(primary) - 2))) : "";
					lines.push(`${cursorMark}${mark} ${primary}${desc ? `  ${desc}` : ""}`);
				}
				lines.push("");
				lines.push(theme.fg("dim", `↑↓/jk 이동 · space 선택 · enter 확정 · / 필터 · esc 취소  (${checked.size}개 선택)`));
			}

			if (filter) {
				lines.push(theme.fg("muted", `필터: "${filter}" (backspace로 삭제)`));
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

		const handleInput = (data: string) => {
			if (kb.matches(data, "tui.select.up") || matchesKey(data, Key.up) || data === "k") move(-1);
			else if (kb.matches(data, "tui.select.down") || matchesKey(data, Key.down) || data === "j") move(1);
			else if (kb.matches(data, "tui.select.pageUp") || matchesKey(data, Key.pageUp)) move(-maxVisible);
			else if (kb.matches(data, "tui.select.pageDown") || matchesKey(data, Key.pageDown)) move(maxVisible);
			else if (matchesKey(data, Key.space)) toggle();
			else if (data === "a") items.forEach((i) => checked.add(i.value));
			else if (data === "x") checked.clear();
			else if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
				done({ selected: items.filter((i) => checked.has(i.value)).map((i) => i.value), cancelled: false });
			} else if (matchesKey(data, Key.escape) || matchesKey(data, Key.esc)) {
				done({ selected: [], cancelled: true });
			} else if (data === "/") {
				filter = "";
				filtered = recompute();
			} else if (matchesKey(data, Key.backspace)) {
				filter = filter.slice(0, -1);
				filtered = recompute();
			} else if (data.length === 1 && !matchesKey(data, Key.tab)) {
				filter += data;
				filtered = recompute();
			}
		};

		// Keep the cursor within the (possibly filtered) list.
		if (cursor >= filtered.length) cursor = Math.max(0, filtered.length - 1);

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
