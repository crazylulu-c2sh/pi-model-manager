import { test } from "node:test";
import assert from "node:assert/strict";
import { showMultiSelect, type MultiSelectResult } from "../multiselect.ts";

const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
const kb = { matches: () => false };
const items = ["llama-3", "qwen-7b", "qwen-32b", "mistral"].map((v) => ({ value: v, label: v }));

async function run(keys: string[]): Promise<{ result: MultiSelectResult; lines: string[] }> {
	let lines: string[] = [];
	const result = await showMultiSelect(
		{
			ui: {
				custom: (factory: any) =>
					new Promise<MultiSelectResult>((resolve) => {
						const c = factory({}, theme, kb, resolve);
						for (const k of keys) {
							c.handleInput(k);
							lines = c.render(100);
						}
					}),
			},
		},
		"t",
		items,
	);
	return { result, lines };
}

test("typing a filter with a/j/k/x does not trigger shortcuts", async () => {
	const { result } = await run(["/", ..."llama", "\r", " ", "\r"]);
	assert.deepEqual(result.selected, ["llama-3"]);
});

test("a / x act on the filtered items only", async () => {
	const { result } = await run(["/", ..."qwen", "\r", "a", "\r"]);
	assert.deepEqual(result.selected, ["qwen-7b", "qwen-32b"]);
});

test("cursor is clamped when the filter shrinks the list", async () => {
	// move to the last item, then filter to one item and toggle it
	const { result } = await run(["j", "j", "j", "/", ..."llama", "\r", " ", "\r"]);
	assert.deepEqual(result.selected, ["llama-3"]);
});

test("esc in filter mode clears the filter; esc again cancels", async () => {
	const { result } = await run(["/", ..."zzz", "\x1b", "a", "\x1b"]);
	assert.equal(result.cancelled, true);
});
