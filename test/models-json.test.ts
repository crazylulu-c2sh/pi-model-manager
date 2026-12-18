import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConcurrentModificationError, loadModelsFile, replaceModel, saveModelsFile } from "../models-json.ts";

const tmpFile = () => join(mkdtempSync(join(tmpdir(), "pmm-")), "models.json");

test("save refuses when the file changed on disk after loading", () => {
	const p = tmpFile();
	writeFileSync(p, JSON.stringify({ providers: { a: { models: [{ id: "x" }] } } }));
	const file = loadModelsFile(p);
	writeFileSync(p, JSON.stringify({ providers: { b: {} } })); // another session
	file.providers.c = {};
	assert.throws(() => saveModelsFile(file, p), ConcurrentModificationError);
	assert.ok(JSON.parse(readFileSync(p, "utf8")).providers.b, "other session's change kept");
	saveModelsFile(file, p, { force: true });
	assert.ok(JSON.parse(readFileSync(p, "utf8")).providers.c);
});

test("saving the same object twice is not a conflict", () => {
	const p = tmpFile();
	writeFileSync(p, JSON.stringify({ providers: {} }));
	const file = loadModelsFile(p);
	file.providers.a = {};
	saveModelsFile(file, p);
	file.providers.b = {};
	saveModelsFile(file, p);
	assert.deepEqual(Object.keys(JSON.parse(readFileSync(p, "utf8")).providers), ["a", "b"]);
});

test("replaceModel swaps the whole entry", () => {
	const p = tmpFile();
	writeFileSync(p, JSON.stringify({ providers: { a: { models: [{ id: "x", compat: { q: 1 }, contextWindow: 1 }] } } }));
	const file = loadModelsFile(p);
	assert.equal(replaceModel(file, "a", { id: "x", contextWindow: 2 }), true);
	assert.deepEqual(file.providers.a.models, [{ id: "x", contextWindow: 2 }]);
	assert.equal(replaceModel(file, "a", { id: "nope" }), false);
});
