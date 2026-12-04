# Backend: CLI 가속 (`cli-accelerated`)

`tools/mousepeek.mjs` (또는 설치된 `mousepeek` / `mpeek` 명령)를 사용할 수 있을 때의 명령 매핑입니다.  
CLI는 **외부 의존성 0개(Node.js 18+ 내장 모듈만 사용)**로 동작하며, 탐색 예산(라운드·항목 상한)을 기계적으로 강제하고 대상 저장소에 임시 파일을 남기지 않습니다.

> 아래 예시의 `mousepeek`은 전역 설치 시 `mousepeek` 또는 `mpeek`, 저장소/스킬 내 직접 실행 시 `node <경로>/mousepeek.mjs`로 바꿔 부릅니다. 대상 저장소가 현재 작업 디렉터리가 아니면 `--root <대상 경로>`를 붙입니다.

## 1. 한정 탐색 및 1-shot 컨텍스트 조회 (`locate`)

```bash
# 1걸음: 예산 초기화 + 저장소 구조(예산 초과 시 깊이 2 자동 압축) + 낱말별 후보 파일
mousepeek find start [--base|--wide] <낱말1> <낱말2> ...

# 2걸음: 후보 파일의 선언부 / Markdown 절 / Protobuf 선언 목록 (80줄 이하 파일은 본문 자동 인라인)
mousepeek find skeleton [--no-inline] <파일1> <파일2> ...

# 3걸음(권장 — 1-shot): 심볼 본문(대형 클래스는 멤버 요약) + 1홉 callees/callers + 불확실성 요약
# `Class::method`, `Class.method`, C++ 템플릿 특수화(`Class<T>::method`) 지원, 다수 심볼 배치 시 출력 예산 자동 조절
mousepeek peek [--callers N|--no-callers] [--callees N|--no-callees] [--body-lines N] <심볼|파일::심볼> ...

# 3걸음(문서 절·줄 범위): 문서 절 또는 임의 줄 범위 읽기 (항목당 160줄 및 출력 예산 상한)
mousepeek find body <심볼|파일::심볼|파일#절제목|파일:시작-끝> ...

# 현재 모드와 남은 걸음 확인
mousepeek find limits
```

- `peek`은 OS 임시 폴더의 `(mtime, size)` 기반 증분 심볼 캐시를 자동 사용해 대상 저장소를 오염시키지 않고 재조회 지연을 줄입니다.
- `peek`, `refs`, `find skeleton`, `find body` 모두 전체 출력을 8.5KB 이내로 제어해 도구 출력 잘림(truncation)을 방지합니다. 불확실성 요약 줄(`# summary: ...`)에 미표시 호출자나 모호 후보가 크면 필요한 심볼에 대해서만 `refs`로 확장 확인합니다.
- 한 번에 넘긴 항목 수가 모드 상한(`base`: skeleton 10/2회, body 15/3회 | `wide`: skeleton 20/4회, body 30/5회)을 넘거나 라운드 상한에 도달하면 CLI가 요청을 거절합니다.
- 거절되면 우회하지 말고 후보를 압축해 다시 호출하거나, 라운드 소진 시 지금까지 읽은 내용으로 목록을 확정합니다.

## 2. 수정 중 조회 및 사후 검증 (`edit-verify`)

```bash
# 어휘 참조 검색 (경로 범위 지정, 다중 낱말 OR, 코드 전용 필터, 감싼 심볼 qualname 함께 표시)
mousepeek refs [--path <디렉터리|파일>] [--code-only] [--limit 80] [--substring] [-i] <낱말1> [낱말2...]

# HEAD(또는 --base-ref) 대비 추가·수정·삭제된 심볼 목록
mousepeek changed [--base-ref HEAD]
```

- `refs`는 캐시를 쓰지 않고 현재 파일을 실시간으로 읽으며, **제품 코드 -> 테스트 -> 자동 생성 파일 -> 문서** 순으로 감싼 심볼 qualname과 함께 출력합니다.
- 대형 저장소에서 대상 모듈이나 파일을 이미 알고 있다면 반드시 **`--path <디렉터리|파일>`**(반복 또는 쉼표 구분 가능)과 **`--code-only`**(주석·문서 제외)를 함께 써서 무관한 모듈 노이즈를 차단합니다.
- 여러 키워드를 한 번에 찾을 때는 별도 호출로 쪼개지 말고 `refs --path <경로> <단어1> <단어2>`로 한 번에 OR 조회합니다. 완전 일치 0건이면 부분 일치 후보 건수를 `--substring` 힌트로 안내합니다.
- `changed`는 `git diff`와 `git ls-files --others`를 바탕으로 작업 트리의 모든 변경 소스 파일에서 심볼 단위 차이를 계산합니다.

## 3. 선택형 프로젝트 설정 & LSP 병행

- **Zero-config 기본값**: 설정 파일이 없어도 `git ls-files`(`.gitignore` 자동 준수)와 기본 제외 목록(`node_modules`, `build`, `dist`, `vendor`, `third_party`, `__pycache__` 등)으로 바로 동작합니다.
- **세밀한 제외가 필요할 때만**: 대상 저장소 루트에 `.mousepeek.toml`([`templates/mousepeek.toml`](../../templates/mousepeek.toml))을 두고 `exclude`, `test`, `mode`를 지정할 수 있습니다.
- **LSP와 역할 분담**: C++ 템플릿/매크로 오버로드 해석이나 대형 TypeScript/Rust 타입 추론처럼 컴파일러 수준의 정밀도가 필요할 때는 LSP(`clangd`, `tsserver`, `rust-analyzer`)나 빌드로 검증하고, `mousepeek`은 빠른 3걸음 범위 특정과 어휘 잔존 참조(`refs`)·심볼 diff(`changed`) 확인에 사용합니다.
