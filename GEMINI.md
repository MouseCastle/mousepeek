# GEMINI.md — Antigravity / Gemini CLI Entrypoint

이 파일은 **Antigravity** 및 **Gemini CLI** 환경의 진입점입니다.
코드 탐색·검증 규칙의 단일 진실 공급원(SSOT)은 [`AGENTS.md`](./AGENTS.md)에 정의되어 있습니다.

> Antigravity는 `AGENTS.md`와 `GEMINI.md`를 함께 자동 탐색하므로, 컨텍스트 중복을 피하기 위해 본 파일은 얇은 어댑터 역할만 수행합니다.

## 실행 지침

1. [`AGENTS.md`](./AGENTS.md)가 아직 컨텍스트에 로드되지 않았다면(예: Gemini CLI 단독 실행 환경) 가장 먼저 읽습니다.
2. `AGENTS.md`의 실행 순서에 따라 [`rules/00-core.md`](./rules/00-core.md), 필요한 워크플로우 규칙(`rules/workflows/`), 실행 환경에 맞는 백엔드 규칙(`rules/backends/`)만 선택 로드합니다(Progressive Disclosure).
3. 수정 완료 전 [`checklists/edit-gate.md`](./checklists/edit-gate.md)로 심볼 변경과 영향 범위를 검증합니다.
