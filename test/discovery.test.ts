import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { discoverModels, needsV1Suffix, storageBaseUrl, stripListingPath } from "../discovery.ts";

test("stripListingPath removes a pasted listing path only", () => {
	assert.equal(stripListingPath("http://h:1234/v1/models/"), "http://h:1234/v1");
	assert.equal(stripListingPath("https://gw/relay/v1/models"), "https://gw/relay/v1");
	assert.equal(stripListingPath("https://x/v1beta/openai"), "https://x/v1beta/openai");
});

test("storageBaseUrl appends /v1 only for LM Studio and Ollama", () => {
	assert.equal(storageBaseUrl("lmstudio", "http://h:1234"), "http://h:1234/v1");
	assert.equal(storageBaseUrl("ollama", "http://h:11434/"), "http://h:11434/v1");
	assert.equal(storageBaseUrl("openai", "https://x/v1beta/openai"), "https://x/v1beta/openai");
	assert.equal(storageBaseUrl("openai", "http://h:1234/v1/models"), "http://h:1234/v1");
});

test("needsV1Suffix recognises version segments", () => {
	assert.equal(needsV1Suffix("http://h:1234"), true);
	assert.equal(needsV1Suffix("http://h:1234/v1"), false);
	assert.equal(needsV1Suffix("https://x/v1beta/openai"), false);
	assert.equal(needsV1Suffix("https://x/api/paas/v4"), false);
	assert.equal(needsV1Suffix("https://gw/relay"), true);
});

function serve(routes: Record<string, unknown>): Promise<{ url: string; close: () => void }> {
	return new Promise((resolve) => {
		const srv = createServer((req, res) => {
			const body = routes[req.url ?? ""];
			res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
			res.end(JSON.stringify(body ?? { error: "nope" }));
		}).listen(0, "127.0.0.1", () => {
			resolve({ url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, close: () => srv.close() });
		});
	});
}

test("LM Studio: max_context_length, vlm -> vision, embeddings filtered", async () => {
	const s = await serve({
		"/api/v0/models": {
			data: [
				{ id: "a-vlm", type: "vlm", max_context_length: 1048576, loaded_context_length: 32768 },
				{ id: "b-llm", type: "llm", max_context_length: 32768 },
				{ id: "emb", type: "embeddings", max_context_length: 2048 },
			],
		},
	});
	try {
		const models = await discoverModels("lmstudio", `${s.url}/v1`, undefined);
		assert.deepEqual(models.map((m) => m.id), ["a-vlm", "b-llm"]);
		assert.equal(models[0].contextWindow, 1048576);
		assert.deepEqual(models[0].input, ["text", "image"]);
		assert.deepEqual(models[1].input, ["text"]);
	} finally {
		s.close();
	}
});

test("Ollama: plain name stored, size shown as detail", async () => {
	const s = await serve({
		"/api/tags": { models: [{ name: "qwen2.5:7b", details: { parameter_size: "7.6B", quantization_level: "Q4_K_M" } }] },
	});
	try {
		const [m] = await discoverModels("ollama", s.url, undefined);
		assert.equal(m.name, "qwen2.5:7b");
		assert.equal(m.detail, "7.6B Q4_K_M");
	} finally {
		s.close();
	}
});

test("OpenAI-compatible listing uses the stored root as-is", async () => {
	const s = await serve({ "/v1beta/openai/models": { data: [{ id: "g" }] } });
	try {
		const models = await discoverModels("openai", `${s.url}/v1beta/openai`, undefined);
		assert.deepEqual(models.map((m) => m.id), ["g"]);
	} finally {
		s.close();
	}
});
