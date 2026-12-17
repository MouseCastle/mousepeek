# mousepeek

**Peek the skeleton first. Bounded 3-step code navigation for AI coding agents — Tree-sitter AST + declarative `.scm` queries, zero native build.**

[English](./README.md) | 한국어

Codex, Claude Code, Antigravity, Gemini CLI에서 **코드베이스 탐색 턴과 불필요한 컨텍스트 누적을 줄이고, 수정 전후의 변경 범위를 차분하게 점검**할 수 있도록 돕는 Rules-first 코드 탐색 규칙 및 Tree-sitter(WASM) 기반 경량 CLI입니다.  
[`mousepad`](https://github.com/MouseCastle/mousepad)(문서·시각화 툴셋)와 같은 SSOT · 점진적 공개 · Skill/Plugin 패키징 구조를 따릅니다.

## 왜 `mousepeek`인가?

AI 코딩 에이전트가 코드 탐색 단계에서 토큰을 많이 소비하는 흔한 원인은 "검색 도구가 없어서"라기보다, **파일을 하나씩 열어보며 턴 수가 길어지고 매 턴 누적된 컨텍스트를 반복해서 다시 읽기 때문**입니다.

`mousepeek`은 상주 데몬이나 무거운 전 파일 그래프 DB 대신, 탐색 흐름을 **① 규칙(Rules/Skill)** 과 **② 2단계 타겟 AST CLI(`tools/mousepeek.mjs`)** 두 층으로 나누어 다음 원칙을 따릅니다.

- **3걸음 한정 탐색(`start -> skeleton -> peek/body`)**: 후보 파일 파악, 선언부/상속 뼈대 확인(80줄 이하 짧은 파일은 본문 자동 인라인), 필요한 심볼/구간 본문 조회를 단계별로 묶어 턴 수와 불필요한 전체 파일 읽기를 줄입니다. 파일 경로를 이미 아는 경우에는 `find start` 없이 바로 `skeleton`/`body`를 호출할 수 있습니다(`base` 세션 자동 초기화).
- **`rg` 가속 1단계 + 타겟 WASM AST (Stale DB 없음, 네이티브 빌드 없음)**: `rg`가 설치돼 있으면 1단계 스캔에 `rg`를 우선 사용하고(`git grep` -> JS 자동 폴백), 바이너리를 제외한 모든 텍스트 파일을 누락 없이 검색한 뒤 매칭된 코드 파일에만 Tree-sitter `.wasm`과 `.scm`을 지연 로딩합니다. `--code-only` 주석 마스킹 범위(`skipSpans`)까지 OS 임시 디렉터리 증분 캐시에 원자적 병합으로 저장합니다.
- **AST 구조 검색 및 선택적 상주 MCP 서버**: `refs`의 컨텍스트 라인(`-C`/`-A`/`-B`), 파일/개수 요약(`-l`/`-c`), AST 정의/다단계+임포트·크로스파일 타입 별칭 상속 조회(`--defs`, `--kind`, `--subclasses`)와 함께, WASM 문법 및 AST 캐시를 메모리에 상주시키는 무의존성 stdio MCP 서버(`mousepeek mcp` / `mousepeek-mcp`)를 제공합니다.
- **프롬프트 캐시와 출력 예산 존중**: 탐색 도중 불필요한 왕복을 피하고, 대형 파일이나 다수 심볼 조회 시 출력을 약 8.5KB 이내로 제어해 도구 출력 잘림을 막습니다.
- **연산 스파인 3-Tier Callee 우선순위 및 간접 디스패치 가시성 (`v0.4–v0.5`)**: `peek`의 1홉 callee를 `spine`(연산/데이터플로우 경로) -> `[state/cache]`(프레임/링/캐시 보존 분기) -> `[obs]`(로그/단언/NVTX/디버그 가드)로 분류해 14개 크로스파일 해석 예산이 로깅 호출에 소진되지 않게 보호하고 실행 순서대로 정렬합니다. 관측 호출은 기본적으로 숨기며(`# filtered-sinks:` 안내, `--all-callees` 또는 MCP `includeSinkCallees: true`로 복원), 프로토타입/형제 정의를 제외한 간접 등록(`[table-ref]`, `[macro-reg]`, `[ffi-bind]`)과 동적 호출 힌트(`# dynamic-callees`)도 함께 표시합니다.
- **정직한 한계 명시**: 전처리나 컴파일 없이 동작하는 Tree-sitter AST 기반이며, `ERROR` 노드나 매크로가 감지되면 추측하지 않고 `# uncertainty:` 신호와 어휘 검색(`refs`) 폴백 힌트를 함께 표시합니다. 정밀한 타입 해석이 필요한 경우에는 LSP 병행을 권장합니다.
- **잘 맞는 경우 / 덜 필요한 경우**: 여러 파일·모듈에 걸친 수정 영향 범위를 잡을 때 유용하며, 이미 정확한 1~2개 파일과 패턴을 알고 있는 아주 국소적인 검색은 기본 `grep`/`read`만으로 충분할 수 있습니다.

## 빠른 시작

```bash
git clone https://github.com/MouseCastle/mousepeek.git
cd mousepeek
npm install
```

### 사용 방식
- **Skill / Plugin으로 설치 (CLI 에이전트 권장)**: `npm run export:skill` 또는 `npm run export:antigravity` / `npm run export:claude`로 패키징해 설치하면, 코드 탐색/수정 요청 시 온디맨드로 로드됩니다. 자세한 옵션(`--self-contained` 포함)은 [`export/README.md`](./export/README.md)를 참고하세요.
- **상주형 stdio MCP 서버 실행 (MCP 지원 호스트 권장)**: `node tools/mcp-server.mjs --root /path/to/repo` (또는 `mousepeek mcp` / `mousepeek-mcp`)로 6개 간결한 MCP 도구(`mousepeek_start`, `mousepeek_skeleton`, `mousepeek_peek`, `mousepeek_body`, `mousepeek_refs`, `mousepeek_changed`)를 메모리 상주 WASM/캐시 상태로 제공합니다. 호출당 8.5KB 출력 예산은 유지하면서 병렬 MCP 호출을 막던 CLI 3/5라운드 거절 제한을 완화했고, NDJSON과 헤더 순서 무관 `Content-Length` 프레이밍을 모두 지원합니다.
- **CLI 단독 실행 (Zero-config, 네이티브 빌드 불필요)**: Node.js 18+와 순수 WASM 문법(`web-tree-sitter` + `tree-sitter-wasms`)으로 동작하며, `PATH`(또는 `MOUSEPEEK_RG_BIN`)에 `rg`가 있으면 1단계 스캔을 자동 가속합니다.
- **전역 명령어 설치 (선택)**: 저장소 루트에서 `npm link`를 실행하면 `mousepeek`, `mpeek`, `mousepeek-mcp` 명령을 어디서나 호출할 수 있습니다.
- **회귀 테스트 실행**: `npm test`로 11개 언어 `.scm` 쿼리 컴파일, 멀티 에이전트 동시성, P0/P1 CLI, MCP stdio 테스트를 검증할 수 있습니다.

### MCP 클라이언트 설정 예시 (Claude Code / Antigravity / Cursor)

```json
{
  "mcpServers": {
    "mousepeek": {
      "command": "node",
      "args": ["/path/to/mousepeek/tools/mcp-server.mjs"]
    }
  }
}
```

> **단일 서버로 멀티 저장소 공유**: 모든 6개 MCP 도구는 선택적 `root` 파라미터를 지원하며 저장소별로 독립된 `LazyAstCache`를 메모리에 유지합니다. 프로젝트마다 서버를 중복 등록할 필요 없이 `--root`를 생략하고 호출 시 `root` 경로를 전달하거나, 고정 기본 경로가 필요할 때만 `"--root", "/path/to/target-repo"`를 추가하세요.  
> `rg`가 기본 `PATH` 밖에 있다면 `"env": { "MOUSEPEEK_RG_BIN": "/path/to/rg" }`를 추가하세요. `rg`가 없어도 1단계 스캔은 `git grep` -> JS로 자동 폴백합니다.

### CLI 맛보기

```bash
# 1걸음(경로를 이미 알면 생략 가능): 저장소 구조 + 키워드별 후보 파일 (WASM 미사용)
node tools/mousepeek.mjs find start --root /path/to/repo auth token refresh

# 2걸음: 후보 파일의 선언부/상속/헤딩 뼈대 확인 (80줄 이하 자동 인라인, 세션 자동 초기화)
node tools/mousepeek.mjs find skeleton --root /path/to/repo src/auth/session.py src/auth/tokens.py

# 3걸음(1-shot): 심볼 본문(160줄 캡) + AST 1홉 callees/imports + 균형 callers + 불확실성 카운트
node tools/mousepeek.mjs peek --root /path/to/repo SessionManager::refresh

# 전 텍스트 파일 어휘/정규식 검색 (-C 컨텍스트, -l/-c 요약, --and, -E, --code-only)
node tools/mousepeek.mjs refs --root /path/to/repo -c --code-only --no-tests refresh_token
node tools/mousepeek.mjs refs --root /path/to/repo -C 2 --path src/auth --code-only refresh_token

# AST 구조 검색 (정의/종류 필터, 다단계 및 import/크로스파일 타입 별칭 포함 서브클래스/트레이트 구현체 1샷 조회)
node tools/mousepeek.mjs refs --root /path/to/repo --subclasses SQLCompiler --product-only
node tools/mousepeek.mjs refs --root /path/to/repo --defs --kind class,interface --path src/

# 작업 완료 후: HEAD 대비 리프 수정 심볼 + 컴팩트 diff 미리보기 + 1홉 제품 호출자 원샷 확인
node tools/mousepeek.mjs changed --root /path/to/repo --product-only

# 선택적 상주형 stdio MCP 서버 (NDJSON + Content-Length 자동 감지)
node tools/mousepeek.mjs mcp --root /path/to/repo
```

## 벤치마크

4개 공개 오픈소스 저장소(`opencv@32eb7ee` 10개 모듈 체크아웃, `vite@38cc8c9`, `django@27c5302`, `ripgrep@3e85c6c`)를 대상으로 Node.js와 강한 어휘 기준선(`rg 14.1.1`) 대비 실측한 결과입니다.

### 1. 결정적 CLI 출력 절감 및 상주 MCP 실행 속도 (`v0.3.0`)

핵심 대형 파일 3개를 직접 읽는 크기와 `mousepeek find skeleton`(CLI 콜드 / 웜 vs 상주 `mousepeek mcp` 메모리 웜), 그리고 단순 리터럴 검색(`rg -n -w` vs `rg` 1단계가 활성화된 `mousepeek refs --product-only`) 비교입니다.

| 저장소 (커밋 / 언어) | 핵심 3파일 원본 (줄 / 크기) | `skeleton` 출력 | 절감률 | `skeleton` 콜드 / 웜 CLI / **웜 MCP** | `rg -n -w` vs `refs` (웜) |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **`opencv`** (`32eb7ee` / C++, 10모듈) | 9,942줄 / 496.5 KB | 8.4 KB | **-98.3%** | 460ms / 97ms / **5ms** | 789ms vs **391ms** |
| **`django`** (`27c5302` / Python) | 8,471줄 / 349.4 KB | 8.3 KB | **-97.6%** | 443ms / 262ms / **17ms** | 3,446ms vs 3,791ms |
| **`vite`** (`38cc8c9` / TypeScript) | 2,434줄 / 72.9 KB | 4.6 KB | **-93.6%** | 244ms / 130ms / **5ms** | 558ms vs **507ms** |
| **`ripgrep`** (`3e85c6c` / Rust) | 2,304줄 / 84.4 KB | 7.0 KB | **-91.7%** | 534ms / 96ms* / **13ms** | 566ms vs 1,135ms |

*상주형 `mousepeek mcp`는 WASM 문법과 저장소별 `LazyAstCache`를 메모리에 유지해 3파일 `skeleton`을 **5~17ms**에 처리합니다. (`ripgrep` 웜 CLI는 OS 캐시 적중 시 96ms, 콜드 디스크 기준 732ms.)*

### 2. C++ 매크로 마스킹 복구율 (`opencv@32eb7ee`)

일반 `tree-sitter-cpp`는 선언부 속성 매크로(`CV_EXPORTS_W`, `CV_WRAP`, `CV_FINAL`)에서 파싱이 자주 깨집니다. 전처리기 없이 1:1 오프셋을 유지하는 범용 마스킹으로 구조를 복구합니다.

| 헤더 파일 | 줄 수 | Raw `ERROR` 노드 | `mousepeek` `ERROR` 노드 | 감소율 | 추출 클래스 (Raw -> `mousepeek`) |
| :--- | ---: | ---: | ---: | ---: | ---: |
| `core.hpp` | 3,566 | 172 | 7 | **-95.9%** | 9 -> 23 |
| `persistence.hpp` | 1,289 | 78 | 3 | **-96.2%** | 11 -> 8 (중복 오류 정리) |
| `imgproc.hpp` | 4,710 | 228 | 4 | **-98.2%** | 8 -> 8 (239개 심볼) |
| `dnn.hpp` | 2,164 | 341 | 46 | **-86.5%** | 18 -> 20 |

### 3. 에이전트 E2E 비교 (Strong `rg` Baseline vs `mousepeek` CLI 및 MCP)

동일 `flash` 모델, 동일 실무 탐색 프롬프트, 콜드 캐시 조건에서 측정했습니다. 대조군은 `rg 14.1.1` + 라인 범위 읽기를 지시한 강한 기준선입니다. `CLI` 실행은 첫 턴 규칙 로딩 토큰과 호출당 셸/Node 기동 비용을 포함하며, `MCP` 실행은 상주형 `mousepeek mcp` 서버를 직접 호출했습니다(워크스페이스 `read_file` 우회 0건, 호스트의 첫 턴 Lazy MCP 스키마 JSON 5건 읽기 포함). 아래 모든 실행은 100% Recall / 0 오탐을 달성했습니다.

| 시나리오 (저장소 / 범위) | 실험군 | 턴 수 | 툴 호출 | Peak 컨텍스트 | 총 토큰 | 소요 시간 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| **경로 미제시 Blind 탐색** (`django`, `QuerySet.iterator()` 스트리밍 및 백엔드 감사, 3,889파일) | Strong `rg` | 19 | 48 | 62.3k | 674.7k | 114s |
| | `mousepeek` CLI | **11 (-42.1%)** | **23 (-52.1%)** | **56.8k (-8.9%)** | **378.7k (-43.9%)** | **111s (-2.6%)** |
| **멀티모듈 및 매크로 탐색** (`opencv`, `cv::Algorithm` 10개 모듈 감사, 1,933파일) | Strong `rg` | 12 | 37 | 56.5k | 449.4k | **105s** |
| | `mousepeek` CLI | **9 (-25.0%)** | **24 (-35.1%)** | **51.6k (-8.7%)** | **303.3k (-32.5%)** | 107s (+1.9%) |
| **경로 제시 컴파일러 감사** (`django`, `SQLCompiler` 서브클래스, 3,889파일) | Strong `rg` | **8** | **28** | 51.2k | 246.0k | **59s** |
| | `mousepeek` v0.3 CLI | **8 (0.0%)** | 31 (+10.7%) | 56.3k (+9.8%) | 265.0k (+7.7%) | 124s* |
| | **`mousepeek` v0.3 MCP** | 9** (+12.5%) | 29** (+3.6%) | **38.5k (-24.8%)** | **212.1k (-13.8%)** | 60s (+1.7%) |
| **소규모 크레이트 트레이트 감사** (`ripgrep`, `Matcher` / `Sink` 크레이트, 149파일) | Strong `rg` | 16 | **26** | **70.9k** | 688.1k | **89s** |
| | `mousepeek` v0.3 CLI | **11 (-31.3%)** | 44 (+69.2%) | 79.5k (+12.1%) | **472.2k (-31.4%)** | 143s* |
| **경로 제시 파이프라인** (`vite`, `PluginContainer` + `ModuleGraph`, 2,236파일) | Strong `rg` | 14 | 32 | 73.2k | 598.7k | 81s |
| | `mousepeek` v0.2 / v0.3 CLI | 12~13 (-7~-14%) | 42~44 (+31~+38%) | 71.7~88.2k | 472.5~637.7k*** | 114~148s* |
| | **`mousepeek` v0.3 MCP** | **11 (-21.4%)** | **28** (-12.5%) | **63.3k (-13.5%)** | **380.7k (-36.4%)** | **64s (-21.0%)** |

*\*v0.3 CLI 실행은 3개 서브에이전트를 동시 병렬 실행(디스크/CPU 경합)했고 호출당 셸+Node 기동 비용을 포함합니다. \*\*MCP 집계에는 호스트의 1턴째 Lazy 스키마 로딩(5건, 약 2초)이 포함되며, 실제 탐색 호출은 23건(`django`) 및 22건(`vite`)입니다. \*\*\*`vite` v0.3 CLI 단일 실행 편차는 최종 보고서 출력량이 9.4k 토큰(v0.2는 3k)으로 길어진 영향이 포함돼 있습니다.*

**정리 — 실사용 권장 기준:**

| 환경 / 작업 유형 | 권장 구성 | 이유 |
| :--- | :--- | :--- |
| **MCP 지원 호스트** (Claude Code, Antigravity, Cursor) | **`mousepeek mcp`** 기본 탐색 도구 | WASM 문법과 AST 캐시 메모리 상주(웜 3파일 `skeleton` **5~17ms**), 규칙 문서 로딩 제거. 실기 MCP E2E에서 `vite`는 5개 지표 전부 `rg` 역전(턴 -21%, 토큰 -36%, 시간 -21%), `django`는 토큰(-14%)과 Peak 컨텍스트(-25%) 우세 및 동등 시간(`60s` vs `59s`). |
| **CLI 전용 에이전트** (대형 저장소, Blind 탐색, C++ 매크로, `--subclasses`, `changed`) | **Skill/Plugin + `mousepeek` CLI** | 턴 **-25% ~ -42%**, 총 토큰 **-31% ~ -44%** 절감 및 다단계/별칭 상속 100% 탐지 (`django` `SQLCompiler` 7/7 vs `rg` 4/7). |
| **이미 아는 1~2파일 단순 리터럴 검색** (10턴 미만, CLI 전용) | **단독 `rg` + 라인 범위 읽기** | 구조 압축 이득이 적은 국소 조회에서는 CLI 호출당 셸/Node 기동과 규칙 로딩 비용을 피하는 편이 빠름. |
| **컴파일러 수준 타입/템플릿/오버로드 정밀 해석** | **LSP 병행** (`clangd`, `pyright`, `rust-analyzer`, `tsserver`) | `mousepeek`은 전처리기/타입 체커 없는 구문 AST 도구이므로 정밀한 시맨틱 검증은 LSP 또는 빌드와 병행 권장. |

## 구성 요소

| 영역 | 구성 파일 | 역할 |
| :--- | :--- | :--- |
| **공통 불변 원칙** | [`rules/00-core.md`](./rules/00-core.md) | 턴 예산, 프롬프트 캐시 보호, 정직한 불확실성, `qualname` 기록, Zero-config |
| **워크플로우 규칙** | [`rules/workflows/`](./rules/workflows/) | 3걸음 한정 탐색([`locate.md`](./rules/workflows/locate.md)), 수정·사후 검증([`edit-verify.md`](./rules/workflows/edit-verify.md)), 리팩토링 경계([`refactor-scope.md`](./rules/workflows/refactor-scope.md)) |
| **백엔드 매핑** | [`rules/backends/`](./rules/backends/) | 기본 도구 병렬 배칭([`native-tools.md`](./rules/backends/native-tools.md)), CLI 가속([`cli-accelerated.md`](./rules/backends/cli-accelerated.md)) |
| **타겟 AST CLI / MCP / 쿼리** | [`tools/`](./tools/), [`queries/`](./queries/) | 2단계 `rg`/AST CLI([`mousepeek.mjs`](./tools/mousepeek.mjs)), 상주형 stdio MCP 서버([`mcp-server.mjs`](./tools/mcp-server.mjs)), 지연 로딩 AST 엔진([`_ast.mjs`](./tools/_ast.mjs)), 11개 언어 선언적 쿼리([`queries/*.scm`](./queries/)) |
| **회귀 테스트 · 오프라인 분석** | [`test/`](./test/), [`eval/`](./eval/) | 11개 언어 쿼리·동시성 회귀 테스트([`mousepeek.test.mjs`](./test/mousepeek.test.mjs)) 및 4분류 우회 분석기([`analyze-bypasses.mjs`](./eval/analyze-bypasses.mjs)) |
| **템플릿 · 체크리스트** | [`templates/`](./templates/), [`checklists/`](./checklists/) | 3종 수정 범위 목록([`scope-plan.md`](./templates/scope-plan.md)), 선택형 설정([`mousepeek.toml`](./templates/mousepeek.toml)), 완료 점검([`edit-gate.md`](./checklists/edit-gate.md)) |
| **패키징 · 배포** | [`export/`](./export/README.md) | SSOT 원본을 Skill(`SKILL.md`) · Plugin(`plugin.json`) 번들로 변환하고 링크·구문·쿼리 자동 검증 |

### 지원 언어 (지연 로딩 Tree-sitter WASM + `.scm` 쿼리)
- **C**, **C++**, **Python**, **JavaScript**, **TypeScript / TSX**, **Go**, **Rust**, **Java**, **C#**, **Kotlin** (대상 파일에서 실제 발견된 확장자의 `.wasm`과 `.scm`만 런타임 지연 로딩, 2단계 어휘 사전 필터 + 타겟 AST 파싱, 범용 C/C++ 선언부 속성 매크로 마스킹 포함)
- **Markdown** (`#` 절 목차 및 `파일#절 제목` 본문 추출), **Protobuf** (`message`/`service`/`rpc`/`enum`), **CMake** (`add_library`/`add_executable`/`function`/`macro`) — WASM 미사용 경량 추출
- 미지원 확장자는 줄 범위(`파일:시작-끝`)와 어휘 검색(`refs`)으로 매끄럽게 폴백합니다.

## 지원 에이전트 플랫폼

| 플랫폼 | 진입점 파일 | 역할 |
| :--- | :--- | :--- |
| **Codex / 표준 에이전트** | [`AGENTS.md`](./AGENTS.md) | 동결된 단일 진실 공급원(SSOT) · 실행 프로토콜 및 작업 라우터 |
| **Claude Code** | [`CLAUDE.md`](./CLAUDE.md) | Claude Code 전용 진입점 (`@AGENTS.md` 참조) |
| **Antigravity / Gemini CLI** | [`GEMINI.md`](./GEMINI.md) | Antigravity · Gemini CLI 전용 진입점 (중복 로딩 방지 어댑터) |

## 오프라인 쿼리 개선 루프

언어별 엣지 케이스가 나올 때마다 `AGENTS.md` 프롬프트를 늘리지 않고, 데이터와 쿼리만으로 정확도를 높입니다.

1. `npm run eval:bypasses -- <transcript.jsonl>`로 실제 `PARSER_QUERY_MISS`와 예산 한도·에이전트 습관을 분리합니다.
2. 익명화한 최소 재현 조각을 `test/fixtures/edge-cases/`와 `test/mousepeek.test.mjs`에 추가합니다.
3. 해당 `queries/<lang>.scm`(또는 범용 마스커)만 보완한 뒤 `npm test`로 회귀 0건을 확인합니다.

## 관련 프로젝트

- [`mousepad`](https://github.com/MouseCastle/mousepad) — 동일한 SSOT · 점진적 공개 · Skill/Plugin 구조를 공유하는 문서 및 다이어그램 툴셋
- [`mousetrap`](https://github.com/MouseCastle/mousetrap) — C++/CUDA/PTX/Nsight 및 Python 대상 무의존성 기계적 병목 분석 엔진 (CLI + MCP)

## 라이선스

이 프로젝트는 [MIT License](./LICENSE)를 따릅니다.
