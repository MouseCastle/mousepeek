# mousepeek — Bounded Code Navigation & Verification Protocol

이 파일은 모든 AI 코딩 에이전트(Codex, Claude Code, Antigravity, Gemini CLI 등)가 **최소 턴과 예측 가능한 토큰 예산 안에서 수정 지점을 찾고, 수정 후 영향도를 결정론적으로 검증**하기 위한 단일 진실 공급원(Single Source of Truth, SSOT) 진입점입니다.

> 파일 전체를 무작정 열어 훑지 마세요. 뼈대(`skeleton`)만 먼저 살짝 들여다보고(`peek`), 필요한 심볼 본문만 골라 읽습니다.

## 1. 필수 실행 순서 (Execution Protocol)

코드베이스 탐색·수정·리팩토링 요청을 받으면 작업에 앞서 아래 순서를 따릅니다.

1. **작업 유형 · 백엔드 판별**:
   - 작업 유형을 아래 라우팅 테이블(`탐색` / `수정·검증` / `리팩토링 경계`)로 분류합니다(복합 가능).
   - 실행 환경에 `tools/mousepeek.mjs` (또는 `mousepeek` / `mpeek` CLI)가 있는지 확인해 **CLI 가속 모드**와 **기본 도구(Native Tools) 모드** 중 맞는 백엔드를 고릅니다.
2. **공통 불변 원칙 선행 로드**: [`rules/00-core.md`](./rules/00-core.md)를 먼저 읽습니다.
3. **워크플로우 · 백엔드 규칙 선택 로드**: 아래 라우팅 테이블에 따라 현재 작업에 필요한 워크플로우 규칙(`rules/workflows/`)과 백엔드 매핑(`rules/backends/`)만 선택 로드합니다(Progressive Disclosure).
4. **한정 탐색 및 수정 수행**:
   - **소형 Fast-path**: 단일 파일·심볼이 이미 명시된 소형 작업은 3걸음을 생략하고 곧장 `peek <파일::심볼>`(또는 지정 범위 읽기)로 진입합니다.
   - 일반 탐색에서는 `start → skeleton → peek/body` 3걸음(심볼이 뚜렷하면 `start → peek` 2걸음)과 모드 예산(`base` 기본 / 광범위 작업은 `wide`)을 지킨 뒤 [`templates/scope-plan.md`](./templates/scope-plan.md) 형식으로 수정 범위를 확정합니다.
   - 탐색 중에는 사용자에게 중간 질문을 던지지 않고(프롬프트 캐시 보호), 불확실한 갈림길은 목록 뒤에 한 줄로 기록합니다.
5. **수정 후 검증 게이트**: 코드 수정이 끝나면 [`rules/workflows/edit-verify.md`](./rules/workflows/edit-verify.md)와 [`checklists/edit-gate.md`](./checklists/edit-gate.md) 기준으로 심볼 변경분(`changed`), 호출자 영향, 삭제 심볼의 잔존 참조(`refs`)를 점검합니다.

### 첫 사용 · 동작 검증 안내 (First-Run Smoke Check)
- 에이전트가 `mousepeek` 규칙·스킬·플러그인을 불러왔으나 사용자가 아직 구체적인 탐색·수정 대상을 지정하지 않은 경우, 현재 저장소에서 가벼운 1회 동작 확인을 제안합니다.
  - 제안 문구 예시: *"설치 · 동작 확인을 겸해 현재 저장소에서 핵심 진입점 심볼을 3걸음(`start → skeleton → peek/body`)으로 한 번 찾아볼까요?"*
- 이미 구체적인 작업 지시가 들어온 경우에는 이 안내를 생략하고 즉시 1~5단계로 진입합니다.

## 2. 작업별 라우팅 테이블

| 구분 | 항목 | 언제 읽나 | 규칙 파일 | 참고 틀(선택) |
| :--- | :--- | :--- | :--- | :--- |
| **Core** | **공통 불변 원칙** | 모든 작업 시작 전 (필수) | [`rules/00-core.md`](./rules/00-core.md) | — |
| **Workflow** | **3걸음 한정 탐색 (`locate`)** | 버그 위치 파악, 기능 추가 지점 찾기, 수정 범위 확정 | [`rules/workflows/locate.md`](./rules/workflows/locate.md) | [`templates/scope-plan.md`](./templates/scope-plan.md) |
| **Workflow** | **수정 · 사후 검증 (`edit-verify`)** | 코드 편집 중 영향 확인, 편집 완료 후 `changed` · `refs` 교차 검증 | [`rules/workflows/edit-verify.md`](./rules/workflows/edit-verify.md) | [`checklists/edit-gate.md`](./checklists/edit-gate.md) |
| **Workflow** | **리팩토링 경계 점검 (`refactor-scope`)** | 대형 클래스·모듈 분리, 공유 상태·파일 경계 재설계 | [`rules/workflows/refactor-scope.md`](./rules/workflows/refactor-scope.md) | [`templates/mousepeek.toml`](./templates/mousepeek.toml) |
| **Backend** | **기본 도구 배칭 (`native-tools`)** | `mousepeek` CLI를 쓰지 않고 기본 `grep`/`find`/`read`로 수행할 때 | [`rules/backends/native-tools.md`](./rules/backends/native-tools.md) | — |
| **Backend** | **CLI 가속 (`cli-accelerated`)** | `tools/mousepeek.mjs` 또는 `mousepeek`/`mpeek` 명령을 사용할 때 | [`rules/backends/cli-accelerated.md`](./rules/backends/cli-accelerated.md) | [`templates/mousepeek.toml`](./templates/mousepeek.toml) |

### 규칙 우선순위 및 호환 원칙
- **Zero-config 우선**: 대상 저장소에 설정 파일(`.mousepeek.toml`)이 없어도 `.gitignore`와 기본 제외 규칙만으로 즉시 동작합니다. 대상 저장소 워킹 트리에 임시 상태 파일을 남기지 않습니다.
- **정직한 불확실성**: 구조 추출기(AST/정규식)가 잡지 못하는 동적 호출·매크로·문자열 디스패치가 있을 수 있으므로, **"참조 없음"은 반드시 어휘 검색(`refs` 또는 `grep`)으로 교차 확인한 뒤에만 결론**냅니다.
- **우선순위**: 워크플로우 세부 규칙 > [`rules/00-core.md`](./rules/00-core.md) (단, 턴 예산·캐시 보호·정직한 불확실성 원칙은 예외 없이 지킵니다.)

## 3. 저장소 청결 원칙 (Repository Hygiene)

- 이 저장소(`mousepeek`)는 **탐색·검증 룰셋, 경량 결정론 CLI(`tools/`), 템플릿·체크리스트, 패키징 스크립트(`export/`)만** 버전 관리합니다.
- 외부 대상 프로젝트의 인덱스 캐시, 탐색 상태 파일, 테스트 산출물, `dist/` 빌드 결과물은 이 저장소 내부에 커밋하지 않습니다.
