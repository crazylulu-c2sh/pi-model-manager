import { test } from "node:test";
import assert from "node:assert/strict";
import { entryFromTemplate } from "../index.ts";

const template = {
	id: "first",
	name: "first",
	reasoning: true,
	compat: { thinkingFormat: "chat-template" },
	samplingParams: { temperature: 1 },
	contextWindow: 131072,
	maxTokens: 32768,
	input: ["text"] as Array<"text" | "image">,
	headers: { "x-first": "1" },
};

test("keeps each model's discovered limits unless the user typed them", () => {
	const e = entryFromTemplate(template, { id: "second", contextWindow: 1048576, input: ["text", "image"], inputKnown: true }, undefined, new Set());
	assert.equal(e.id, "second");
	assert.equal(e.contextWindow, 1048576);
	assert.equal(e.maxTokens, 32768, "no own value -> template");
	assert.deepEqual(e.input, ["text", "image"]);
	assert.deepEqual(e.compat, template.compat);
	assert.notEqual(e.compat, template.compat, "deep copy");
	assert.equal(e.headers, undefined, "first model's other fields are not copied");
});

test("unknown input modalities follow the template", () => {
	const e = entryFromTemplate({ ...template, input: ["text", "image"] }, { id: "o", input: ["text"] }, undefined, new Set());
	assert.deepEqual(e.input, ["text", "image"]);
});

test("typed limits apply to all", () => {
	const e = entryFromTemplate(template, { id: "second", contextWindow: 1048576, input: ["text"] }, undefined, new Set(["contextWindow"]));
	assert.equal(e.contextWindow, 131072);
});

test("existing entry keeps its own name and extra fields", () => {
	const prev = { id: "second", name: "My name", headers: { a: "b" }, compat: { old: true } };
	const e = entryFromTemplate({ ...template, compat: undefined }, { id: "second", name: "disc", input: ["text"] }, prev, new Set());
	assert.equal(e.name, "My name");
	assert.deepEqual(e.headers, { a: "b" });
	assert.equal(e.compat, undefined, "template without preset clears it");
});

import { levelsForModel } from "../settings-json.ts";

test("levelsForModel follows pi's supported-level rule", () => {
	assert.deepEqual(levelsForModel({}), ["off"]);
	assert.deepEqual(levelsForModel({ reasoning: true }), ["off", "minimal", "low", "medium", "high"]);
	assert.deepEqual(
		levelsForModel({ reasoning: true, thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", xhigh: "xhigh" } }),
		["off", "low", "high", "xhigh"],
	);
});
