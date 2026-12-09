# Backend: CLI 가속 (`cli-accelerated`)

`tools/mousepeek.mjs` (또는 설치된 `mousepeek` / `mpeek` 명령)를 사용할 수 있을 때의 명령 매핑입니다.  
CLI는 **지연 로딩 Tree-sitter(WASM) AST 엔진 + 선언적 `.scm` 쿼리**로 동작하며(네이티브 빌드 불필요), 탐색 예산(라운드·항목 상한)을 기계적으로 강제하고 대상 저장소에 임시 파일을 남기지 않습니다.

> 아래 예시의 `mousepeek`은 전역 설치 시 `mousepeek` 또는 `mpeek`, 저장소/스킬 내 직접 실행 시 `node <경로>/mousepeek.mjs`로 바꿔 부릅니다. 대상 저장소가 현재 작업 디렉터리가 아니면 `--root <대상 경로>`를 붙입니다.

## 1. 한정 탐색 및 1-shot 컨텍스트 조회 (`locate`)

```bash
# 1걸음: 예산 초기화 + 저장소 구조(예산 초과 시 깊이 2 자동 압축) + 낱말별 후보 파일
mousepeek find start [--base|--wide] [--session ID] <낱말1> <낱말2> ...

# 2걸음: 후보 파일의 선언부 / Markdown 절 / Protobuf 선언 목록 (80줄 이하 파일은 본문 자동 인라인)
mousepeek find skeleton [--session ID] [--no-inline] <파일1> <파일2> ...

# 3걸음(권장 — 1-shot): 심볼 본문(대형 클래스는 멤버 요약) + 1홉 callees/callers + 불확실성 요약
# `Class::method`, `Class.method`, C++ 템플릿 특수화(`Class<T>::method`) 지원, 다수 심볼 배치 시 출력 예산 자동 조절
mousepeek peek [--callers N|--no-callers] [--callees N|--no-callees] [--body-lines N] <심볼|파일::심볼> ...

# 3걸음(문서 절·줄 범위): 문서 절 또는 임의 줄 범위 읽기 (항목당 160줄 및 출력 예산 상한; 4~8개 단위 배치 권장)
mousepeek find body [--session ID] <심볼|파일::심볼|파일#절제목|파일:시작-끝> ...

# 현재 모드와 남은 걸음 확인
mousepeek find limits [--session ID]
```

- `peek`과 `refs`는 1단계 어휘 사전 필터(`git grep -l -I --untracked`, 비-git 폴더는 JS 폴백)로 후보 파일만 추린 뒤 2단계 타겟 AST 파싱을 수행하며, OS 임시 폴더의 `(mtime, size)` 및 `.scm` 해시 기반 증분 캐시를 자동 사용합니다.
- `peek`, `refs`, `find skeleton`, `find body` 모두 전체 출력을 8.5KB 이내로 제어해 도구 출력 잘림(truncation)을 방지합니다. 불확실성 요약 줄(`# summary: ...`, `# uncertainty: AST ERROR/macros ...`)과 다중 모듈 호출자 분포(`# callers distribution: ...`)를 보고 미표시 호출자나 AST 오류 구간이 있으면 필요한 모듈/심볼만 `refs`로 확장 확인합니다.
- `find body`에 15개 이상 대상을 한 번에 몰아넣으면 8.5KB 출력 예산이 과도하게 분할되어 본문이 중간 축약될 수 있으므로, 4~8개 단위로 나누어 조회합니다.
- 한 번에 넘긴 항목 수가 모드 상한(`base`: skeleton 10/2회, body 15/3회 | `wide`: skeleton 20/4회, body 30/5회)을 넘거나 라운드 상한에 도달하면 CLI가 요청을 거절합니다. 같은 저장소에서 병렬 탐색 세션이 겹칠 때는 `--session <ID>`로 예산 상태를 분리할 수 있습니다.
- 거절되면 우회하지 말고 후보를 압축해 다시 호출하거나, 라운드 소진 시 지금까지 읽은 내용으로 목록을 확정합니다.

## 2. 수정 중 조회 및 사후 검증 (`edit-verify`)

```bash
# 어휘/정규식 참조 검색 (경로 지정/제외, 다중 낱말 OR/AND, 정규식, 코드·제품 전용 필터, 감싼 심볼 qualname 함께 표시)
mousepeek refs [--path|-p <디렉터리|파일>] [--exclude|-x <경로|문자열>] [--code-only] [--no-tests|--product-only] [--and] [--regex|-E] [--limit 80] [--substring] [-i] <낱말|패턴>...

# HEAD(또는 --base-ref) 대비 추가·수정·삭제된 심볼 목록
mousepeek changed [--base-ref HEAD]
```

- `refs`는 캐시를 쓰지 않고 현재 파일을 실시간으로 읽으며, **제품 코드 -> 테스트 -> 자동 생성 파일 -> 문서** 순으로 감싼 심볼 qualname과 함께 출력합니다.
- 대형 저장소에서 대상 모듈이나 파일을 이미 알고 있다면 **`--path <디렉터리|파일>`**(반복 또는 쉼표 구분), **`--code-only`**(한 줄·멀티라인 블록 주석 및 문서 제외), 제품 코드만 필요할 때는 **`--no-tests`**를 함께 써서 노이즈를 차단합니다.
- `read`/`write` 같은 고빈도 가상 메서드나 복합 시그니처를 찾을 때는 모듈별로 여러 번 쪼개기 전에 **`--and`**(한 줄에 모든 토큰 동시 포함) 또는 **`-E` / `--regex`**(정규식 1패턴)로 한 번에 좁힙니다. 단일 파일이 매칭을 독식해 잘리면 출력 하단의 최다 파일 힌트를 보고 **`--exclude` / `-x <파일명|경로>`**로 제외해 1회 재조회합니다.
- 여러 키워드를 한 번에 찾을 때는 별도 호출로 쪼개지 말고 `refs --path <경로> <단어1> <단어2>`로 한 번에 OR 조회합니다. 완전 일치 0건이면 부분 일치 후보 건수를 `--substring` 힌트로 안내합니다.
- `changed`는 `git diff`와 `git ls-files --others`를 바탕으로 작업 트리의 모든 변경 소스 파일에서 심볼 단위 차이를 계산합니다.

## 3. 선택형 프로젝트 설정 & LSP 병행

- **Zero-config 기본값**: 설정 파일이 없어도 `git ls-files`(`.gitignore` 자동 준수)와 기본 제외 목록(`node_modules`, `build`, `dist`, `__pycache__` 등 전역 제외 + `vendor`, `third_party`, `ThirdParty`, `external` 최상위 루트 한정 제외)으로 바로 동작합니다.
- **세밀한 제외가 필요할 때만**: 대상 저장소 루트에 `.mousepeek.toml`([`templates/mousepeek.toml`](../../templates/mousepeek.toml))을 두고 `exclude`, `test`, `mode`를 지정할 수 있습니다.
- **LSP와 역할 분담**: C++ 템플릿/매크로 오버로드 해석이나 대형 TypeScript/Rust 타입 추론처럼 컴파일러 수준의 정밀도가 필요할 때는 LSP(`clangd`, `tsserver`, `rust-analyzer`)나 빌드로 검증하고, `mousepeek`은 빠른 3걸음 범위 특정과 어휘 잔존 참조(`refs`)·심볼 diff(`changed`) 확인에 사용합니다.
