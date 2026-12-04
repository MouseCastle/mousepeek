# CLAUDE.md — Claude Code Entrypoint

이 저장소는 3개 에이전트 플랫폼(`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`) 호환 코드 탐색·검증 툴셋(`mousepeek`)입니다.
모든 핵심 지침과 라우팅 규칙은 `AGENTS.md`를 단일 진실 공급원(SSOT)으로 유지합니다.

@AGENTS.md

## Claude Code 실행 지침

- 코드베이스 탐색이나 수정 작업을 시작하기 전에 위 `AGENTS.md`의 실행 순서를 따릅니다.
- 반드시 `rules/00-core.md`와 해당 워크플로우(`rules/workflows/`) 및 백엔드 규칙(`rules/backends/`)을 직접 읽고 진행합니다.
- 탐색 단계에서는 파일 전체를 하나씩 순차적으로 열지 말고, `mousepeek` CLI(`tools/mousepeek.mjs`) 또는 병렬 `Grep`/`Read` 배칭으로 3걸음(`start → skeleton → peek/body`) 예산 안에서 범위를 확정합니다.
- 수정 완료 보고 전 `checklists/edit-gate.md` 기준으로 심볼 변경분과 잔존 참조를 점검합니다.
