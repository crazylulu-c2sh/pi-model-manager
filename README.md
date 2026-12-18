# model-manager — /models

[English](README.en.md) | **한국어**

`~/.pi/agent/models.json` 을 대화형으로 편집하는 pi 확장.
로컬 AI 프로바이더(OpenAI 호환, Ollama, LM Studio, Anthropic 호환)의 URL을 넣으면
모델 목록을 자동 발견하고, 선택(멀티셀렉트)하여 models.json에 추가/제거한다.
모델별 **기본 effort**(생각 레벨)도 settings.json에 함께 관리한다.

## 설치

```
pi install git:github.com/crazylulu-c2sh/pi-model-manager
```

또는 이 저장소를 `~/.pi/agent/extensions/model-manager` 에 복사(클론)하면 pi가 자동으로 불러옵니다.
pi 1.10 용입니다 (pi 1.10.0 에서 로딩 확인, `npm test` 는 가짜 UI로 흐름을 검사).

## 사용

pi를 인터랙티브로 실행한 뒤:

```
/models
```

메뉴:
- **＋ 프로바이더 추가** — API 타입 → baseUrl → API key(로컬은 더미 key 가능) →
  provider ID(자동 제안) → 엔드포인트에서 모델 목록 fetch → 멀티셀렉트 →
  모델별 메타데이터(이름/context/maxTokens/비전/reasoning/호환 템플릿) → **기본 effort 지정**.
  `$ENV_VAR`·`!command` 키는 목록 조회 때만 해석하고 models.json 에는 입력한 그대로 저장.
  여러 모델에 "동일 설정"을 적용해도 context/maxTokens 는 직접 입력한 경우에만 공통으로 쓰고,
  아니면 모델마다 발견된 값을 유지
- **＋ 기존 프로바이더에 모델 추가** — 이미 등록된 프로바이더의 엔드포인트 재발견
- **✎ 모델 설정 수정** — 프로바이더 → 모델을 고른 뒤 항목별로 고치고 한 번에 저장:
  이름, 컨텍스트 윈도우(`64k`, `1m`…), 최대 출력(maxTokens), 비전 입력, reasoning,
  호환 템플릿, `samplingParams`(temperature/top_p/top_k/min_p/presence_penalty… JSON),
  모드별 `samplingParamsByThinkingLevel`, 기본 effort, 그리고 모델 항목 JSON 직접 편집
  (headers, cost, compat 등; id 변경은 거부). 현재 세션 모델이면 저장 뒤 바로 적용할지 묻습니다.
- **✎ samplingParams 일괄 변경** — 프로바이더(또는 전체) → ID/이름 부분 일치 필터 → 대상 목록 확인 →
  JSON 편집(기본값: Qwen 권장값 `temperature 1, top_p 0.95, top_k 20, min_p 0`) → 교체/병합 선택
- **－ 모델 제거** / **－ 프로바이더 제거** — models.json 제거 후 settings.json의
  해당 모델 effort 설정도 함께 삭제 확인

## 파일

- `index.ts` — `/models` 커맨드, 메뉴/플로우
- `discovery.ts` — 엔드포인트별 모델 목록 어댑터 + `storageBaseUrl()`
- `models-json.ts` — models.json 읽기/쓰기(자동 백업: 최근 5개)
- `settings-json.ts` — settings.json의 `modelThinkingLevels`(기본 effort) 읽기/쓰기(자동 백업)
- `multiselect.ts` — 다중 선택 TUI: ↑↓/jk 이동, space 선택, a/x 보이는 항목 전체 선택/해제,
  `/` 필터 입력(이때 j/k/a/x 도 글자로 입력됨, enter 적용, esc 지우기), enter 확정, esc 취소
- `test/` — `npm test` (node --test), `npm run check` (tsc)

## 동작 상세

### baseUrl 정규화 (`storageBaseUrl`)

엔드포인트 URL은 **API 루트**여야 합니다 — pi는 이 루트에 `/chat/completions`,
`/v1/messages`를 붙여 호출하기 때문입니다. 사용자가 목록 조회 URL(`…/v1/models`)을
붙여넣으면 `/models` 접미사를 지웁니다.

- LM Studio·Ollama: `/v1`이 없으면 자동으로 붙입니다 (두 서버의 OpenAI 호환 API 위치).
- OpenAI 호환: 경로에 버전 구간(`/v1`, `/v4`, `/v1beta/openai` 등)이 없을 때만 `/v1`을 붙일지 **묻습니다**.
  프록시 경로(`https://gw/relay/v1`)는 그대로 보존되며, 모델 목록도 저장될 루트 기준으로 조회합니다
  (`https://gw/relay/v1/models`).
- LM Studio 네이티브(`/api/v0/models`)·Ollama(`/api/tags`) 목록은 서버 루트에서 조회.
  LM Studio는 `max_context_length`를 컨텍스트로, `type: "vlm"`을 비전 입력으로 쓰고 임베딩 모델은 뺍니다.
  Ollama는 파라미터 크기·양자화를 선택 목록에만 보여 주고 이름에는 넣지 않습니다.
- 기존 프로바이더에 모델을 추가할 때는 저장된 baseUrl 끝의 `/models`만 고치고, 그 밖에는 건드리지 않습니다.

### 기본 effort (`modelThinkingLevels`)

모델을 추가하면 새 모델의 **기본 effort(생각 레벨)**를 묻습니다. 저장 위치는
`~/.pi/agent/settings.json` → `modelThinkingLevels`, 키는 `provider/modelId`.
레벨: `off, minimal, low, medium, high, xhigh, max` 중 그 모델에서 pi가 지원하는 것만 보여 줍니다.
기존 값이 있으면 현재값이 표시되며 선택하면 덮어쓰기입니다.

pi는 settings.json을 시작할 때 메모리에 읽어 두고, 모델 전환 시 그 메모리 값에서 모델별 effort를 찾는다.
그래서 확장은 다음 두 가지로 디스크 변경을 반영한다.
- `/models`에서 effort를 바꾸고 메뉴를 닫으면 자동으로 `/reload` (pi가 settings.json 재로딩).
  이것이 없으면 새 모델이 `defaultThinkingLevel`로 떨어지고, pi가 나중에 `/settings`에서
  모델별 effort를 저장할 때 메모리의 옛 표로 디스크를 덮어써 확장이 쓴 키가 사라질 수 있다.
- `model_select`(세션 복원 제외) 때 settings.json의 해당 모델 effort를 디스크에서 읽어 적용 —
  다른 pi 세션에서 `/models`로 추가한 모델에도 적용된다.

모델/프로바이더를 제거하면 settings.json의 해당 effort 설정도 함께 삭제하도록 확인합니다.

### 호환 템플릿(프리셋)

모델 추가 시 메타데이터 마지막 단계에서 고른다. 프리셋을 바꾸면 이전 프리셋이 넣은
`compat`/`thinkingLevelMap`/`samplingParamsByThinkingLevel`은 지우고 새로 넣는다.

- **Qwen 스타일** — `enable_thinking` + `preserve_thinking`, samplingParams
  `temperature 1, top_p 0.95, top_k 20, min_p 0`
- **Qwen4 스타일** — [Qwen4-35B-A3B Best Practices](https://huggingface.co/Qwen/Qwen4-35B-A3B#best-practices)
  - thinking: `temperature 1, top_p 0.95, top_k 20, min_p 0, presence_penalty 0, repetition_penalty 1`
  - off(비추론): `samplingParamsByThinkingLevel.off` = `temperature 0.7, top_p 0.8, presence_penalty 1.5`
  - `chat_template_kwargs`: `enable_thinking`, `reasoning_effort`(low/high/xhigh, off면 생략), `preserve_thinking: true`
  - pi 레벨 low/high/xhigh/off만 노출(minimal·medium 숨김), 비전 입력, context 1M·maxTokens 262,144(미설정일 때만)
- **OpenAI 스타일** — `reasoning_effort`

## 보장

- 메뉴를 연 뒤 다른 pi 세션·편집기가 models.json 을 바꿨다면 저장 전에 알려 주고,
  덮어쓸지(그 변경은 사라짐, 백업은 남음) 이번 변경을 버릴지 고르게 함
- 모든 저장은 타임스탬프 백업(`models.json.bak-*`, `settings.json.bak-*`) 후 원자적 쓰기 (최근 5개 유지).
  라이브 파일은 옮기지 않고 **복사**로 백업한 뒤 임시 파일을 rename — 저장 중에도 다른 pi 세션이
  models.json을 "없음"으로 읽는 순간이 없음
- 저장 직후 `ctx.modelRegistry.refresh()`로 현재 세션에 반영하고, pi가 새 파일을 거부하면
  오류를 보여주고 방금 만든 백업으로 복원할지 묻는다
- 현재 세션 모델 / settings.json 기본 모델(`defaultProvider`/`defaultModel`)을 제거하려 하면 경고
- settings.json이 깨져 있으면 읽기 단계에서 멈추고 **아무것도 쓰지 않음** (예전엔 `{}`로 덮어쓸 위험)
- 재정의/호환 템플릿을 "없음"으로 바꾸면 기존 모델의 `compat`/`thinkingLevelMap`이 실제로 삭제됨
- 기존 모델 업데이트: 같은 id는 필드 단위로 병합 (compat/samplingParams 보존)
- settings.json의 나머지 필드(defaultThinkingLevel 등)는 그대로 보존
- 저장 후 `/model`을 열면 models.json이 재로딩되어 새 모델이 목록에 나타남

## 라이선스

MIT — [LICENSE](LICENSE)
