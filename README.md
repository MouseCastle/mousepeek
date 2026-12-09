# mousepeek

**Peek the skeleton first. Bounded 3-step code navigation for AI coding agents — Tree-sitter AST + declarative `.scm` queries, zero native build.**

Codex, Claude Code, Antigravity, Gemini CLI에서 **코드베이스 탐색 턴과 불필요한 컨텍스트 누적을 줄이고, 수정 전후의 변경 범위를 차분하게 점검**할 수 있도록 돕는 Rules-first 코드 탐색 규칙 및 Tree-sitter(WASM) 기반 경량 CLI입니다.  
[`mousepad`](https://github.com/MouseCastle/mousepad)(문서·시각화 툴셋)와 같은 SSOT · 점진적 공개 · Skill/Plugin 패키징 구조를 따릅니다.

## 왜 `mousepeek`인가?

AI 코딩 에이전트가 코드 탐색 단계에서 토큰을 많이 소비하는 흔한 원인은 "검색 도구가 없어서"라기보다, **파일을 하나씩 열어보며 턴 수가 길어지고 매 턴 누적된 컨텍스트를 반복해서 다시 읽기 때문**입니다.

`mousepeek`은 거창한 인덱서나 사전 설정 대신, 탐색 흐름을 **① 규칙(Rules/Skill)** 과 **② 경량 CLI(`tools/mousepeek.mjs`)** 두 층으로 나누어 다음 원칙을 따르도록 정리한 실험적·실용 도구입니다.

- **3걸음 한정 탐색(`start → skeleton → peek/body`)**: 후보 파일 파악, 선언부/구조 뼈대 확인, 필요한 심볼·구간 본문 조회를 단계별로 묶어 턴 수와 불필요한 전체 파일 읽기를 줄입니다.
- **프롬프트 캐시와 출력 예산 존중**: 탐색 도중 불필요한 왕복을 피하고, 대형 파일이나 다수 심볼 조회 시 출력 길이를 제한해 컨텍스트 폭증을 억제합니다.
- **정직한 한계 명시**: 전처리나 컴파일 없이 동작하는 Tree-sitter AST 기반이며, `ERROR` 노드나 매크로가 감지되면 추측하지 않고 불확실성 신호와 어휘 검색(`refs`) 폴백 힌트를 함께 표시합니다. 정밀한 타입 해석이 필요한 경우에는 LSP 병행을 권장합니다.
- **잘 맞는 경우 / 덜 필요한 경우**: 여러 파일·모듈에 걸친 수정 영향 범위를 잡을 때 유용하며, 이미 정확한 1~2개 파일과 패턴을 알고 있는 아주 국소적인 검색은 기본 `grep`/`read`만으로 충분할 수 있습니다.

## 빠른 시작

```bash
git clone https://github.com/MouseCastle/mousepeek.git
cd mousepeek
npm install
```

### 사용 방식
- **Skill / Plugin으로 설치 (권장)**: `node export/export-skill.mjs` 또는 `node export/export-plugin.mjs --target antigravity|claude`로 패키징해 설치하면, 코드 탐색·수정 요청 시 온디맨드로 로드됩니다. 자세한 옵션은 [`export/README.md`](./export/README.md)를 참고하세요.
- **CLI 단독 실행 (Zero-config, 네이티브 빌드 불필요)**: Node.js 18+와 순수 WASM 문법(`web-tree-sitter` + `tree-sitter-wasms`)으로 동작하며, 대상 저장소를 오염시키지 않고 바로 실행할 수 있습니다.
- **전역 명령어 설치 (선택)**: 저장소 루트에서 `npm link`를 실행하면 `mousepeek`과 짧은 별칭 `mpeek` 명령을 어디서나 호출할 수 있습니다.
- **회귀 테스트 실행**: `npm test`로 11개 언어 `.scm` 쿼리 컴파일 및 엣지 케이스 회귀 픽스처를 검증할 수 있습니다.

### CLI 맛보기

```bash
# 1걸음: 저장소 구조(대형 저장소 자동 깊이 2 압축) + 키워드별 후보 파일
node tools/mousepeek.mjs find start --root /path/to/repo auth token refresh

# 2걸음: 후보 파일의 선언부/헤딩 뼈대 확인 (80줄 이하 짧은 파일은 본문 자동 인라인)
node tools/mousepeek.mjs find skeleton --root /path/to/repo src/auth/session.py src/auth/tokens.py

# 3걸음(1-shot): 심볼 본문(160줄 캡) + 1홉 callees/callers 1줄 요약 + 불확실성 카운트
node tools/mousepeek.mjs peek --root /path/to/repo SessionManager::refresh

# 어휘/정규식 참조 검색 (경로 지정/제외, OR/AND, 정규식, 코드·제품 전용 필터, 감싼 심볼 함께 표시)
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
| **패키징 · 배포** | [`export/`](./export/README.md) | SSOT 원본을 Skill(`SKILL.md`) · Plugin(`plugin.json`) 번들로 변환하고 링크·구문 자동 검증 |

### 지원 언어 (지연 로딩 Tree-sitter WASM + `.scm` 쿼리)
- **C**, **C++**, **Python**, **JavaScript**, **TypeScript / TSX**, **Go**, **Rust**, **Java**, **C#**, **Kotlin** (대상 파일에서 실제 발견된 확장자의 `.wasm`과 `.scm`만 런타임 지연 로딩, 2단계 어휘 사전 필터 + 타겟 AST 파싱)
- **Markdown** (`#` 절 목차 및 `파일#절 제목` 본문 추출), **Protobuf** (`message`/`service`/`rpc`/`enum`), **CMake** (`add_library`/`add_executable`/`function`/`macro`) — WASM 미사용 경량 추출
- 미지원 확장자는 줄 범위(`파일:시작-끝`)와 어휘 검색(`refs`)으로 매끄럽게 폴백합니다.

## 지원 에이전트 플랫폼

| 플랫폼 | 진입점 파일 | 역할 |
| :--- | :--- | :--- |
| **Codex / 표준 에이전트** | [`AGENTS.md`](./AGENTS.md) | 단일 진실 공급원(SSOT) · 실행 프로토콜 및 작업 라우터 |
| **Claude Code** | [`CLAUDE.md`](./CLAUDE.md) | Claude Code 전용 진입점 (`@AGENTS.md` 참조) |
| **Antigravity / Gemini CLI** | [`GEMINI.md`](./GEMINI.md) | Antigravity · Gemini CLI 전용 진입점 (중복 로딩 방지 어댑터) |

## 저장소 구조

```text
mousepeek/
├── AGENTS.md                        # 공통 진입점 및 작업 라우터 (SSOT)
├── CLAUDE.md                        # Claude Code 진입점
├── GEMINI.md                        # Antigravity / Gemini CLI 진입점
├── LICENSE                          # MIT License
├── package.json                     # 선택적 전역 CLI 설치 (`npm link` → `mousepeek`, `mpeek`)
├── rules/
│   ├── 00-core.md                   # 공통 불변 원칙
│   ├── workflows/
│   │   ├── locate.md                # 3걸음 한정 탐색 (start → skeleton → peek/body)
│   │   ├── edit-verify.md           # 수정 중 조회 · 수정 후 changed / refs 검증
│   │   └── refactor-scope.md        # 다중 파일 클래스·모듈 경계 점검
│   └── backends/
│       ├── native-tools.md          # CLI 없이 기본 grep/read 병렬 배칭 수행 규칙
│       └── cli-accelerated.md       # mousepeek CLI 명령 매핑 및 LSP 병행 가이드
├── tools/
│   ├── mousepeek.mjs                # 2단계 타겟 AST CLI (find / peek / refs / changed)
│   └── _ast.mjs                     # 지연 로딩 Tree-sitter AST 엔진 + 범용 C/C++ 매크로 마스커
├── queries/
│   └── *.scm                        # 11개 언어 선언적 심볼·호출·임포트·불확실성 쿼리
├── test/
│   ├── mousepeek.test.mjs           # `npm test` 쿼리 컴파일·동시성·엣지 케이스 회귀 테스트
│   └── fixtures/edge-cases/         # 익명화 합성 회귀 픽스처
├── eval/
│   └── analyze-bypasses.mjs         # `npm run eval:bypasses` 오프라인 4분류 우회 분석기
├── templates/
│   ├── scope-plan.md                # 수정 범위 3종 목록 포맷
│   └── mousepeek.toml               # 선택형 프로젝트 오버라이드 설정 틀
├── checklists/
│   └── edit-gate.md                 # 탐색·수정 완료 전 자가 점검 체크리스트
└── export/
    ├── README.md                    # Skill · Plugin 내보내기 및 설치 가이드
    ├── export-skill.mjs             # 표준 Agent Skill 패키징 + 무결성 검증
    ├── export-plugin.mjs            # Antigravity · Claude Code Plugin 패키징 + 무결성 검증
    └── _lib.mjs                     # SSOT 수집 · 상대 링크 재작성 · 구문/링크 자동 검증
```

## 설계 원칙

1. **Rules-first, CLI-accelerated**: 도구 설치 없이 규칙만으로도 탐색 턴과 불필요한 전체 파일 읽기를 줄이는 데 초점을 맞추고, CLI가 있으면 스켈레톤·심볼 추출과 출력 예산 제어를 결정론적으로 보조합니다.
2. **Zero Setup, Zero Pollution**: 대상 저장소에 도구 폴더를 복사하거나 임시 상태 파일을 남기지 않습니다. 기본 `.gitignore`를 존중하며 탐색 상태와 캐시는 OS 임시 디렉터리에 격리합니다.
3. **결정론 + 정직한 불확실성**: 요약 캐시나 LLM 추측에 기대지 않고 실제 파일에서 직접 추출합니다. 경량 파서가 놓칠 수 있는 자리는 어휘 검색(`refs`)이나 LSP로 교차 확인합니다.
4. **단순한 저장소 유지**: 툴셋 규칙·CLI·체크리스트·패키징 스크립트만 버전 관리합니다.

## 라이선스

이 프로젝트는 [MIT License](./LICENSE)를 따릅니다.
