# mousepeek

**Peek the skeleton first. Bounded 3-step code navigation for AI coding agents — Tree-sitter AST + declarative `.scm` queries, zero native build.**

[English](./README.md) | 한국어

Codex, Claude Code, Antigravity, Gemini CLI에서 **코드베이스 탐색 턴과 불필요한 컨텍스트 누적을 줄이고, 수정 전후의 변경 범위를 차분하게 점검**할 수 있도록 돕는 Rules-first 코드 탐색 규칙 및 Tree-sitter(WASM) 기반 경량 CLI입니다.  
[`mousepad`](https://github.com/MouseCastle/mousepad)(문서·시각화 툴셋)와 같은 SSOT · 점진적 공개 · Skill/Plugin 패키징 구조를 따릅니다.

## 왜 `mousepeek`인가?

AI 코딩 에이전트가 코드 탐색 단계에서 토큰을 많이 소비하는 흔한 원인은 "검색 도구가 없어서"라기보다, **파일을 하나씩 열어보며 턴 수가 길어지고 매 턴 누적된 컨텍스트를 반복해서 다시 읽기 때문**입니다.

`mousepeek`은 상주 데몬이나 무거운 전 파일 그래프 DB 대신, 탐색 흐름을 **① 규칙(Rules/Skill)** 과 **② 2단계 타겟 AST CLI(`tools/mousepeek.mjs`)** 두 층으로 나누어 다음 원칙을 따릅니다.

- **3걸음 한정 탐색(`start → skeleton → peek/body`)**: 후보 파일 파악, 선언부·상속 뼈대 확인(80줄 이하 짧은 파일은 본문 자동 인라인), 필요한 심볼·구간 본문 조회를 단계별로 묶어 턴 수와 불필요한 전체 파일 읽기를 줄입니다.
- **데몬 없음 · Stale DB 없음 · 네이티브 빌드 없음**: 1단계 어휘 사전 필터(`git grep -l -I --untracked`, 비-git 폴더는 JS 폴백)로 후보 파일만 추린 뒤 해당 확장자의 `.wasm`과 `.scm`만 지연 로딩합니다. 세션 상태와 증분 캐시는 대상 저장소 밖 OS 임시 디렉터리에 락 없는 원자적 병합으로 저장합니다.
- **프롬프트 캐시와 출력 예산 존중**: 탐색 도중 불필요한 왕복을 피하고, 대형 파일이나 다수 심볼 조회 시 출력을 약 8.5KB 이내로 제어해 도구 출력 잘림을 막습니다.
- **정직한 한계 명시**: 전처리나 컴파일 없이 동작하는 Tree-sitter AST 기반이며, `ERROR` 노드나 매크로가 감지되면 추측하지 않고 `# uncertainty:` 신호와 어휘 검색(`refs`) 폴백 힌트를 함께 표시합니다. 정밀한 타입 해석이 필요한 경우에는 LSP 병행을 권장합니다.
- **잘 맞는 경우 / 덜 필요한 경우**: 여러 파일·모듈에 걸친 수정 영향 범위를 잡을 때 유용하며, 이미 정확한 1~2개 파일과 패턴을 알고 있는 아주 국소적인 검색은 기본 `grep`/`read`만으로 충분할 수 있습니다.

## 빠른 시작

```bash
git clone https://github.com/MouseCastle/mousepeek.git
cd mousepeek
npm install
```

### 사용 방식
- **Skill / Plugin으로 설치 (권장)**: `npm run export:skill` 또는 `npm run export:antigravity` / `npm run export:claude`로 패키징해 설치하면, 코드 탐색·수정 요청 시 온디맨드로 로드됩니다. 자세한 옵션(`--self-contained` 포함)은 [`export/README.md`](./export/README.md)를 참고하세요.
- **CLI 단독 실행 (Zero-config, 네이티브 빌드 불필요)**: Node.js 18+와 순수 WASM 문법(`web-tree-sitter` + `tree-sitter-wasms`)으로 동작하며, 대상 저장소를 오염시키지 않고 바로 실행할 수 있습니다.
- **전역 명령어 설치 (선택)**: 저장소 루트에서 `npm link`를 실행하면 `mousepeek`과 짧은 별칭 `mpeek` 명령을 어디서나 호출할 수 있습니다.
- **회귀 테스트 실행**: `npm test`로 11개 언어 `.scm` 쿼리 컴파일, 멀티 에이전트 동시성, 엣지 케이스 회귀 픽스처를 검증할 수 있습니다.

### CLI 맛보기

```bash
# 1걸음: 저장소 구조(대형 저장소 자동 깊이 2 압축) + 키워드별 후보 파일 (WASM 미사용)
node tools/mousepeek.mjs find start --root /path/to/repo auth token refresh

# 2걸음: 후보 파일의 선언부·상속/헤딩 뼈대 확인 (80줄 이하 짧은 파일은 본문 자동 인라인)
node tools/mousepeek.mjs find skeleton --root /path/to/repo src/auth/session.py src/auth/tokens.py

# 3걸음(1-shot): 심볼 본문(160줄 캡) + AST 1홉 callees/imports + 균형 callers + 불확실성 카운트
node tools/mousepeek.mjs peek --root /path/to/repo SessionManager::refresh

# 어휘/정규식 참조 검색 (경로 지정/제외, OR/AND, 정규식, AST 코드·제품 전용 필터, 감싼 심볼 함께 표시)
node tools/mousepeek.mjs refs --root /path/to/repo --path src/auth --code-only --no-tests refresh_token revoke_token
node tools/mousepeek.mjs refs --root /path/to/repo --code-only --no-tests --and write Storage

# 작업 완료 후: HEAD 대비 추가·수정·삭제된 심볼 요약
node tools/mousepeek.mjs changed --root /path/to/repo
```

## 구성 요소

| 영역 | 구성 파일 | 역할 |
| :--- | :--- | :--- |
| **공통 불변 원칙** | [`rules/00-core.md`](./rules/00-core.md) | 턴 예산, 프롬프트 캐시 보호, 정직한 불확실성, `qualname` 기록, Zero-config |
| **워크플로우 규칙** | [`rules/workflows/`](./rules/workflows/) | 3걸음 한정 탐색([`locate.md`](./rules/workflows/locate.md)), 수정·사후 검증([`edit-verify.md`](./rules/workflows/edit-verify.md)), 리팩토링 경계([`refactor-scope.md`](./rules/workflows/refactor-scope.md)) |
| **백엔드 매핑** | [`rules/backends/`](./rules/backends/) | 기본 도구 병렬 배칭([`native-tools.md`](./rules/backends/native-tools.md)), CLI 가속([`cli-accelerated.md`](./rules/backends/cli-accelerated.md)) |
| **타겟 AST CLI · 쿼리** | [`tools/`](./tools/), [`queries/`](./queries/) | 2단계 타겟 AST CLI([`mousepeek.mjs`](./tools/mousepeek.mjs)), 지연 로딩 AST 엔진([`_ast.mjs`](./tools/_ast.mjs)), 11개 언어 선언적 쿼리([`queries/*.scm`](./queries/)) |
| **회귀 테스트 · 오프라인 분석** | [`test/`](./test/), [`eval/`](./eval/) | 11개 언어 쿼리·동시성 회귀 테스트([`mousepeek.test.mjs`](./test/mousepeek.test.mjs)) 및 4분류 우회 분석기([`analyze-bypasses.mjs`](./eval/analyze-bypasses.mjs)) |
| **템플릿 · 체크리스트** | [`templates/`](./templates/), [`checklists/`](./checklists/) | 3종 수정 범위 목록([`scope-plan.md`](./templates/scope-plan.md)), 선택형 설정([`mousepeek.toml`](./templates/mousepeek.toml)), 완료 점검([`edit-gate.md`](./checklists/edit-gate.md)) |
| **패키징 · 배포** | [`export/`](./export/README.md) | SSOT 원본을 Skill(`SKILL.md`) · Plugin(`plugin.json`) 번들로 변환하고 링크·구문·쿼리 자동 검증 |

### 지원 언어 (지연 로딩 Tree-sitter WASM + `.scm` 쿼리)
- **C**, **C++**, **Python**, **JavaScript**, **TypeScript / TSX**, **Go**, **Rust**, **Java**, **C#**, **Kotlin** (대상 파일에서 실제 발견된 확장자의 `.wasm`과 `.scm`만 런타임 지연 로딩, 2단계 어휘 사전 필터 + 타겟 AST 파싱)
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

## 라이선스

이 프로젝트는 [MIT License](./LICENSE)를 따릅니다.
