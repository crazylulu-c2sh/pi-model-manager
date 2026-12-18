/**
 * Scripted end-to-end runs of the /models command against a temp agent dir,
 * with a fake UI answering each prompt in order.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "pmm-agent-"));
process.env.PI_CODING_AGENT_DIR = dir;
const { default: register } = await import("../index.ts");

type Step = { kind: "select" | "input" | "confirm" | "editor" | "custom"; answer: unknown };
const sel = (prefix: string): Step => ({ kind: "select", answer: prefix });
const inp = (v: string): Step => ({ kind: "input", answer: v });
const yes: Step = { kind: "confirm", answer: true };
const no: Step = { kind: "confirm", answer: false };

async function runCommand(script: Step[], opts: { allowErrors?: boolean } = {}) {
	const queue = [...script];
	const log: string[] = [];
	const next = (kind: Step["kind"], title: string) => {
		const step = queue.shift();
		assert.ok(step, `script ran out at ${kind}: ${title}`);
		assert.equal(step.kind, kind, `expected ${step.kind}, got ${kind}: ${title}`);
		log.push(`${kind}: ${title}`);
		return step.answer;
	};
	let reloaded = false;
	const ctx = {
		hasUI: true,
		model: undefined,
		ui: {
			select: async (title: string, options: string[]) => {
				const prefix = next("select", title) as string;
				const hit = options.find((o) => o.startsWith(prefix));
				assert.ok(hit, `no option "${prefix}" in [${options.join(" | ")}]`);
				return hit;
			},
			input: async (title: string) => next("input", title) as string,
			confirm: async (title: string) => next("confirm", title) as boolean,
			editor: async (title: string) => next("editor", title) as string,
			custom: async () => next("custom", "multiselect"),
			notify: (msg: string, level: string) => log.push(`notify[${level}]: ${msg}`),
			setStatus: () => {},
		},
		modelRegistry: {
			refresh: async () => {},
			getError: () => undefined,
			find: (provider: string, id: string) => ({ provider, id }),
			getApiKeyForProvider: async () => undefined,
		},
		reload: async () => {
			reloaded = true;
		},
	};
	let handler: any;
	const pi = {
		registerCommand: (_n: string, def: any) => (handler = def.handler),
		on: () => {},
		setModel: async () => true,
		exec: async () => ({ stdout: "", stderr: "", code: 1, killed: false }),
		getThinkingLevel: () => "off",
		setThinkingLevel: () => {},
	};
	register(pi as any);
	await handler("", ctx);
	assert.equal(queue.length, 0, `unused steps: ${JSON.stringify(queue)}\n${log.join("\n")}`);
	if (!opts.allowErrors) assert.ok(!log.some((l) => l.startsWith("notify[error]")), log.join("\n"));
	return { log, reloaded };
}

const readJson = (name: string) => JSON.parse(readFileSync(join(dir, name), "utf8"));

test("edit model: context, samplingParams, effort", async () => {
	writeFileSync(
		join(dir, "models.json"),
		JSON.stringify({ providers: { p: { api: "openai-completions", baseUrl: "http://h/v1", models: [{ id: "m", reasoning: true, contextWindow: 131072, maxTokens: 32768, samplingParams: { temperature: 1 } }] } } }),
	);
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultThinkingLevel: "low" }));
	const { reloaded } = await runCommand([
		sel("✎ 모델 설정"),
		sel("p"),
		sel("m "),
		sel("컨텍스트"),
		inp("256k"),
		sel("samplingParams"),
		{ kind: "editor", answer: '{"temperature":0.6,"top_p":0.9}' },
		sel("모드별"),
		{ kind: "editor", answer: '{"off":{"temperature":0.7}}' },
		sel("기본 effort"),
		sel("high"),
		sel("💾 저장"),
		sel("완료"),
	]);
	const m = readJson("models.json").providers.p.models[0];
	assert.equal(m.contextWindow, 262144);
	assert.deepEqual(m.samplingParams, { temperature: 0.6, top_p: 0.9 });
	assert.deepEqual(m.samplingParamsByThinkingLevel, { off: { temperature: 0.7 } });
	const settings = readJson("settings.json");
	assert.equal(settings.modelThinkingLevels["p/m"], "high");
	assert.equal(settings.defaultThinkingLevel, "low");
	assert.ok(reloaded, "settings change triggers /reload");
});

test("edit model: raw JSON cannot change the id; cancel discards", async () => {
	const before = readFileSync(join(dir, "models.json"), "utf8");
	const { log } = await runCommand([
		sel("✎ 모델 설정"),
		sel("p"),
		sel("m "),
		sel("{ } JSON"),
		{ kind: "editor", answer: '{"id":"renamed"}' },
		sel("최대 출력"),
		inp("64k"),
		sel("✕ 취소"),
		yes, // discard
		sel("완료"),
	], { allowErrors: true });
	assert.ok(log.some((l) => l.includes("id 는 바꿀 수 없습니다")));
	assert.equal(readFileSync(join(dir, "models.json"), "utf8"), before);
});

test("add LM Studio provider: env key resolved for discovery, per-model limits kept", async () => {
	let auth = "";
	const srv = createServer((req, res) => {
		auth = String(req.headers.authorization ?? "");
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				data: [
					{ id: "a-vlm", type: "vlm", max_context_length: 1048576 },
					{ id: "b-llm", type: "llm", max_context_length: 32768 },
					{ id: "emb", type: "embeddings" },
				],
			}),
		);
	});
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
	process.env.PMM_TEST_KEY = "secret";
	try {
		await runCommand([
			sel("＋ 프로바이더 추가"),
			sel("LM Studio"),
			inp(url),
			inp("$PMM_TEST_KEY"),
			inp("lms"),
			{ kind: "custom", answer: { selected: ["a-vlm", "b-llm"], cancelled: false } },
			yes, // same settings for all
			inp(""), // name
			inp(""), // context
			inp(""), // max tokens
			yes, // keep vision
			sel("없음"),
			yes, // confirm entry
			no, // default effort
			no, // switch model
			sel("완료"),
		]);
	} finally {
		srv.close();
	}
	assert.equal(auth, "Bearer secret");
	const lms = readJson("models.json").providers.lms;
	assert.equal(lms.apiKey, "$PMM_TEST_KEY", "stored unresolved");
	assert.equal(lms.baseUrl, `${url}/v1`);
	const byId = Object.fromEntries(lms.models.map((m: any) => [m.id, m]));
	assert.equal(byId["a-vlm"].contextWindow, 1048576);
	assert.equal(byId["b-llm"].contextWindow, 32768);
	assert.deepEqual(byId["b-llm"].input, ["text"]);
	assert.deepEqual(byId["a-vlm"].input, ["text", "image"]);
});
