# mousepeek Export (Skill · Plugin 패키징)

`mousepeek`은 루트의 `AGENTS.md`, `rules/`, `tools/`, `queries/`, `templates/`, `checklists/`를 단일 진실 공급원(SSOT)으로 유지합니다.  
이 디렉터리의 스크립트는 원본을 복제 관리하지 않고, 각 에이전트 플랫폼의 **Skill** 또는 **Plugin** 규격에 맞춰 패키징한 뒤 무결성을 자동 검증합니다.

> 생성된 출력물(`dist/`)은 `.gitignore`에 포함되어 저장소에 커밋되지 않습니다.

## 1. Skill로 내보내기 (Antigravity · Claude Code · Codex 공통)

표준 `SKILL.md` + `references/` + `scripts/` 구조로 내보냅니다. 코드 탐색·검증 작업일 때만 온디맨드로 로드되므로 평소 대화 컨텍스트를 소모하지 않습니다.

```bash
# 기본 출력 경로: dist/skill/mousepeek/
node export/export-skill.mjs
# 또는: npm run export:skill

# 원하는 경로로 바로 내보내기
node export/export-skill.mjs --out /path/to/skills

# 의존성(web-tree-sitter, tree-sitter-wasms)까지 번들에 함께 포함하기 (선택)
node export/export-skill.mjs --self-contained
```

### 플랫폼별 설치 경로
- **Antigravity (전역)**: `~/.gemini/config/skills/` (`--out ~/.gemini/config/skills`)
- **Antigravity / Codex (프로젝트 단위)**: `<project>/.agents/skills/`
- **Claude Code (전역 / 프로젝트)**: `~/.claude/skills/` 또는 `<project>/.claude/skills/`

## 2. Plugin으로 내보내기 (Antigravity · Claude Code)

플러그인 단위로 켜고 끌 수 있는 번들로 내보냅니다. 기본값은 **Skill 온디맨드 방식**이며, 모든 대화에서 상시 라우터 규칙을 활성화하고 싶을 때만 `--with-rule`을 붙입니다.

```bash
# Antigravity 네이티브 플러그인 (기본 출력: dist/plugin-antigravity/mousepeek/)
node export/export-plugin.mjs --target antigravity
# 또는: npm run export:antigravity

# Antigravity 플러그인 + 상시 라우터 규칙(rules/AGENTS.md) 포함
node export/export-plugin.mjs --target antigravity --with-rule

# Claude Code 플러그인 (기본 출력: dist/plugin-claude/mousepeek/)
node export/export-plugin.mjs --target claude
# 또는: npm run export:claude

# 지정 경로로 바로 내보내기 (예: Antigravity 전역 플러그인 폴더)
node export/export-plugin.mjs --target antigravity --out ~/.gemini/config/plugins

# 의존성(web-tree-sitter, tree-sitter-wasms)까지 번들에 함께 포함하기 (선택)
node export/export-plugin.mjs --target antigravity --self-contained
```

### 플랫폼별 설치 경로
- **Antigravity (전역)**: `~/.gemini/config/plugins/mousepeek/`
- **Antigravity (프로젝트 단위)**: `<project>/.agents/plugins/mousepeek/`
- **Claude Code**: `.claude-plugin/plugin.json`이 포함된 `mousepeek/` 디렉터리를 플러그인 경로로 등록

## 3. 자동 무결성 검증 항목

내보내기 직후 [`_lib.mjs`](./_lib.mjs)가 아래 항목을 자동으로 검증하며, 1건이라도 실패하면 비정상 종료(exit code 1)합니다.

1. **`SKILL.md` 규격**: YAML frontmatter 존재 여부, 소문자 kebab-case `name`, `description` 필수 확인
2. **상대 링크 정합성**: 내보낸 모든 `.md` 파일의 상대 링크가 패키지 내부 실제 파일로 해석되는지 전수 검사 (외부 탈출 링크 차단)
3. **SSOT 누락 방지**: `rules/workflows/`와 `rules/backends/`에 추가된 새 규칙 파일이 빠짐없이 포함되고 `AGENTS.md` / `SKILL.md`에 라우팅되었는지 검증
4. **모듈 · 쿼리 검증**: `scripts/` 아래 모든 `.js` / `.mjs` 파일에 `node --check` 실행 및 `queries/*.scm` 누락·빈 파일 여부 확인
5. **플러그인 매니페스트 검증**: `plugin.json` JSON 유효성, Antigravity 허용 필드 화이트리스트(`suggestedPrompts` 최대 3개 포함), `--with-rule` 사용 시 `rules/AGENTS.md`에 frontmatter 미포함 여부 확인
