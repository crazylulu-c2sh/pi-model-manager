# model-manager — /models

**English** | [한국어](README.md)

A [pi](https://github.com/badlogic/pi-mono) extension for editing `~/.pi/agent/models.json` interactively.
Give it the URL of a local AI provider (OpenAI-compatible, Ollama, LM Studio, Anthropic-compatible).
It discovers the models that provider serves. You pick models from a multi-select list to add them to
models.json or remove them. It also manages each model's **default effort** (thinking level) in settings.json.

The UI text is in Korean. This README gives each menu label with an English translation.

## Install

```
pi install git:github.com/crazylulu-c2sh/pi-model-manager
```

You can also copy (or clone) this repository to `~/.pi/agent/extensions/model-manager`, and pi loads it automatically.
Built for pi 1.10. Loading was checked on pi 1.10.0, and `npm test` drives the flows through a fake UI.

## Usage

Start pi interactively, then run:

```
/models
```

Menu:
- **＋ 프로바이더 추가** (add provider): API type → baseUrl → API key (a dummy key works for local servers) →
  provider ID (suggested) → fetch the model list from the endpoint → multi-select →
  per-model metadata (name, context, maxTokens, vision, reasoning, compat template) → **default effort**.
  A `$ENV_VAR` or `!command` key is resolved only for the listing request. models.json stores it as you typed it.
  When you apply "same settings" to several models, context and maxTokens are shared only if you typed them.
  Otherwise each model keeps its own discovered values.
- **＋ 기존 프로바이더에 모델 추가** (add models to an existing provider): run discovery again on a registered provider's endpoint.
- **✎ 모델 설정 수정** (edit model settings): pick a provider and a model, change fields one by one, then save them all at once.
  You can change the name, context window (`64k`, `1m`…), max output (maxTokens), vision input, reasoning,
  compat template, `samplingParams` (temperature, top_p, top_k, min_p, presence_penalty… as JSON),
  per-level `samplingParamsByThinkingLevel`, and default effort. You can also edit the model entry as raw JSON
  (headers, cost, compat, …), but changing the id is refused. If the model is the current session's model,
  it asks whether to apply the changes right away after saving.
- **✎ samplingParams 일괄 변경** (bulk-edit samplingParams): provider (or all) → substring filter on ID/name → review the targets →
  edit JSON (default: Qwen's recommended `temperature 1, top_p 0.95, top_k 20, min_p 0`) → choose replace or merge.
- **－ 모델 제거** / **－ 프로바이더 제거** (remove models / remove provider): removes them from models.json,
  then asks whether to delete their effort settings from settings.json too.

## Files

- `index.ts`: the `/models` command, menus and flows
- `discovery.ts`: per-endpoint model listing adapters and `storageBaseUrl()`
- `models-json.ts`: reads and writes models.json (automatic backups, 5 most recent kept)
- `settings-json.ts`: reads and writes settings.json `modelThinkingLevels` (default effort), with automatic backups
- `multiselect.ts`: multi-select TUI. ↑↓/jk move, space toggles, a/x check/uncheck every shown item,
  `/` enters a filter (j/k/a/x are typed as text there; enter applies, esc clears), enter confirms, esc cancels
- `test/`: `npm test` (node --test), `npm run check` (tsc)

## Details

### baseUrl normalization (`storageBaseUrl`)

The endpoint URL must be the **API root**, because pi appends `/chat/completions` or
`/v1/messages` to it. If you paste the listing URL (`…/v1/models`), the `/models` suffix is removed.

- LM Studio and Ollama: `/v1` is added when missing, because both servers serve their OpenAI-compatible API there.
- OpenAI-compatible: it **asks** before adding `/v1`, and only when the path has no version segment
  (`/v1`, `/v4`, `/v1beta/openai`, …). Proxy paths (`https://gw/relay/v1`) are kept as entered, and the
  model list is fetched relative to the root that gets stored (`https://gw/relay/v1/models`).
- LM Studio native (`/api/v0/models`) and Ollama (`/api/tags`) lists are fetched from the server root.
  For LM Studio, `max_context_length` becomes the context window and `type: "vlm"` means vision input.
  Embedding models are left out. For Ollama, parameter size and quantization appear in the picker only,
  not in the stored name.
- When adding models to an existing provider, only a trailing `/models` on the stored baseUrl is fixed.
  Nothing else in it is changed.

### Default effort (`modelThinkingLevels`)

When you add models, it asks for each new model's **default effort** (thinking level). It is stored in
`~/.pi/agent/settings.json` → `modelThinkingLevels`, keyed by `provider/modelId`.
Levels: `off, minimal, low, medium, high, xhigh, max`. Only the levels pi supports for that model are offered.
An existing value is shown as the current one, and choosing a level overwrites it.

pi reads settings.json into memory at startup and looks up per-model effort there on a model switch.
So the extension makes disk changes take effect in two ways:
- After you change an effort in `/models` and close the menu, it runs `/reload` automatically (pi re-reads settings.json).
  Without that, a new model would fall back to `defaultThinkingLevel`. Later, when pi saves per-model
  effort from `/settings`, it would write its stale in-memory table to disk and drop the keys this extension wrote.
- On `model_select` (except session restore), it reads that model's effort from settings.json on disk and applies it.
  This also covers models added with `/models` in another pi session.

When you remove models or a provider, it asks whether to delete their effort settings from settings.json as well.

### Compat templates (presets)

You choose one at the last metadata step when adding a model. Switching presets removes the
`compat`, `thinkingLevelMap` and `samplingParamsByThinkingLevel` the previous preset added, then adds the new ones.

- **Qwen style**: `enable_thinking` + `preserve_thinking`, samplingParams
  `temperature 1, top_p 0.95, top_k 20, min_p 0`
- **Qwen4 style**: [Qwen4-35B-A3B Best Practices](https://huggingface.co/Qwen/Qwen4-35B-A3B#best-practices)
  - thinking: `temperature 1, top_p 0.95, top_k 20, min_p 0, presence_penalty 0, repetition_penalty 1`
  - off (non-thinking): `samplingParamsByThinkingLevel.off` = `temperature 0.7, top_p 0.8, presence_penalty 1.5`
  - `chat_template_kwargs`: `enable_thinking`, `reasoning_effort` (low/high/xhigh, omitted when off), `preserve_thinking: true`
  - exposes only the pi levels low/high/xhigh/off (minimal and medium hidden), vision input,
    context 1M and maxTokens 262,144 (only when not already set)
- **OpenAI style**: `reasoning_effort`

## Guarantees

- If another pi session or an editor changes models.json after you open the menu, you are told before saving.
  You choose between overwriting (their change is lost; the backup remains) and dropping this change.
- Every save makes a timestamped backup (`models.json.bak-*`, `settings.json.bak-*`) and then writes atomically
  (5 most recent backups kept). The live file is never moved: it is **copied** to the backup, and a temp file is
  renamed over it. Another pi session never sees models.json as missing during a save.
- Right after saving, `ctx.modelRegistry.refresh()` applies the change to the current session. If pi rejects the
  new file, the error is shown and it asks whether to restore the backup it just made.
- Removing the current session's model or the settings.json default model (`defaultProvider`/`defaultModel`) asks for confirmation first.
- If settings.json is malformed, it stops at the read step and **writes nothing**, instead of risking an overwrite with `{}`.
- Setting the compat template to "none" really removes an existing model's `compat` and `thinkingLevelMap`.
- Updating an existing model merges field by field for the same id, so compat and samplingParams are kept.
- Other settings.json fields (defaultThinkingLevel, …) are preserved as they are.
- After saving, opening `/model` reloads models.json and the new models appear in the list.

## License

MIT, see [LICENSE](LICENSE)
