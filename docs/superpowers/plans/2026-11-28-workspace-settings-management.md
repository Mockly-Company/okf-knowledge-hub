# 워크스페이스 설정 관리 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. 계획 승인 전 제품 코드를 변경하지 않는다. 기존 미커밋 변경을 보존하고, commit/push/PR/실제 팀 설정 변경은 별도 승인 후 진행한다.

**Goal:** 사용자가 앱에서 워크스페이스를 등록하고, 저장소·문서 폴더·프로젝트 보드를 편집하여 변경 내용을 확인한 뒤 직접 저장한다.

**Architecture:** 공용 원격 조회기는 유지한다. 개인 등록 registry, 서버가 보관하는 미리보기·변경안, GitHub 조건부 저장, UI gateway를 분리한다. 앱과 MCP는 같은 등록 정보·공유 정의를 해석하되 현재 선택은 각각의 세션 상태로 유지한다.

**Tech Stack:** Rust 1.88, Tauri, 기존 GithubService/LocalSettingsStore, React/TypeScript, 기존 디자인 시스템, Vitest/Storybook/Playwright.

**Spec:** `docs/superpowers/specs/2026-11-23-shared-workspace-source-design.md`의 2026-11-28 기준 및 PR #116 시안. 이 계획은 이전 계획의 단계 B 이후 작업 분해를 대체한다.

## 시작점과 완료 범위

- main: PR #117 병합 완료(`fa7e234`). MCP SDK·공용 정의 조회·다중 문서 저장소·제외 폴더 조회는 다시 구현하지 않는다.
- 작업 브랜치: `feat/workspace-settings-management`.
- 미커밋 `settings/workspace_registry.rs`: 저장·선택·별칭·해제 기록 기반 및 테스트 8개가 있다. 서비스·앱·MCP에 연결되지 않았으므로 등록 기능 완료로 계산하지 않는다.
- 이전 검증: Rust 745 passed/1 ignored, Clippy, Rust 1.88 check 통과. 새 작업 검증을 대신하지 않는다.
- #116: 별도 시안 PR. 전체 fixture를 제품 코드로 복사하지 않고 컴포넌트·상태·테스트를 분리해 옮긴다.
- 이번 작업의 완료는 **실제 관리 화면 → 실제 gateway → 조건부 저장 → 앱/MCP 재조회**까지다. Storybook 시안 완료와 구분한다.

## Global Constraints

- 원본은 팀이 등록한 기준 저장소의 `.okf/workspace.yml`이며 제품 저장소나 특정 팀을 하드코딩하지 않는다.
- 여러 변경을 모아 한 번 확인하고 직접 저장한다. 사용자 화면에 PR·별도 승인자·병합 대기를 넣지 않는다.
- 브랜치 보호·권한 부족은 오류로 표시한다. 보호 우회·force push·자동 PR 생성·자동 병합을 하지 않는다.
- 기존 settings 키·clone·인증·사용자 수정 파일·MCP 실행 journal을 자동 이관/삭제하지 않는다. 자동 등록도 하지 않는다.
- 등록은 권한 부여가 아니다. 인증된 GitHub 사용자의 실제 접근 범위를 사용한다.
- 앱 화면 용도는 `문서`·`코드`다. 기존 YAML의 frontend/backend 등 세부 roles를 임의로 삭제·변환하지 않는다.
- 폴더 선택은 상위 포함·하위 제외·더 깊은 재포함을 모두 이번 범위에서 지원한다. 시안만 지원하거나 조회 경로 일부에서 재포함을 무시한 상태로 완료 처리하지 않는다.
- 한 저장소가 여러 워크스페이스에 연결될 수 있다. 같은 registry 안에서 동일 기준 저장소를 중복 등록하거나 다른 출처의 같은 UUID를 자동 병합하지 않는다.
- 개인별 기본 보드는 추가하지 않는다. 설정 화면의 기본 보드 변경은 팀 설정 변경이다.
- 오류 시 편집 상태를 유지한다. 취소·단순 조회·새로고침은 GitHub 쓰기를 하지 않는다.
- 설명은 필요한 오류·결정 안내만 남긴다. 한 줄 목록, 용도 chip, 고정 액션/변경 기호 정렬, 하단 취소·저장, 일정한 다이얼로그 크기를 유지한다.
- 개발 검증은 임시 settings와 가짜 GitHub transport를 사용한다. 실제 팀 설정 쓰기 테스트는 별도 승인 전 금지한다.

## Review Focus

1. 등록 해제 후 legacy fallback이 항목을 부활시키는지 — 작업 1·5·11.
2. 미리보기/확인/저장 사이 원격 변경·다른 workspace 선택·로그아웃이 발생했을 때 다른 대상에 쓰는지 — 작업 2·10.
3. 원격 저장 성공 뒤 응답 유실/로컬 저장 실패/재시작이 겹쳐 중복 commit 또는 잘못된 성공 표시가 생기는지 — 작업 10.
4. YAML의 알 수 없는 필드·기존 역할·담당자·문서 범위가 UI 편집으로 유실되거나 재포함이 목록/본문/자산에서 다르게 해석되는지 — 작업 6·7A–7C.
5. fork·저장소 이전·권한으로 숨겨진 404·보호 브랜치가 일반 저장 성공/파일 없음으로 오인되는지 — 작업 2·10·11·12.

## 진행 규칙

각 번호는 독립적으로 검증할 수 있는 한 작업 단위다. 실패하는 테스트 작성 → 실패 확인 → 구현 → 관련 테스트와 전체 회귀 검사 → 결과 기록 순서로 진행한다. 아래의 테스트명은 새로 추가할 계약이며, 이미 같은 동작을 검증하는 테스트가 있으면 재사용하고 위치를 기록한다. 여러 작업을 한 번에 완료 처리하지 않는다.

## 작업 1. 등록 저장 기반을 공용 서비스에 연결

**Files:** `src-tauri/src/settings/workspace_registry.rs`, `settings/service.rs`, `state.rs`.

**Interfaces:** `LocalSettingsService::workspace_registry(&self) -> &WorkspaceRegistry`. 서비스 clone들은 같은 registry/변경 잠금을 공유한다. registry snapshot의 단일 키 저장 계약은 유지한다.

- [x] `service_clones_share_registration_updates`: 서비스 clone에서 등록 후 다른 clone/재시작에서 같은 항목 조회. legacy 원문·clone 경로는 동일.
- [x] `failed_registration_keeps_selection_and_aliases`: 기존 `failed_save_preserves_both_selection_and_registrations`와 손상/미지원 registry 테스트 재사용. 실패 시 전체 이전 값 보존.
- [x] `explicit_removal_blocks_legacy_alias_resolution`: 해제된 ID와 이전 별칭은 legacy fallback과 구분되는 Removed로 반환. 운영 fallback 연결은 작업 5에서 검사.
- [x] 아직 새 UI에 노출하지 않고 서비스의 읽기·쓰기 연결만 구현.
- [x] 검증: `cargo test --lib settings::` 99개 PASS, Rust 전체 747개 PASS/1 ignored.

**완료:** 새 registry가 재사용 가능한 서비스가 되고 기존 설정을 바꾸지 않는다.

## 작업 2. 저장소 조회와 등록 확인 API

**Files:** 새 `src-tauri/src/workspace/management.rs`, `commands/workspace_management.rs`, 기존 `workspace/shared_read.rs`, `state.rs`, `lib.rs`.

**Interfaces:** `preview_workspace_registration(source) -> RegistrationPreview`; `confirm_workspace_registration(previewId, confirmation) -> ManagedWorkspaceDetail`. `source`는 주소/선택한 저장소 ID로 식별하고 GitHub 메타데이터로 ID를 검증한다. 미리보기는 서버가 10분 동안 보관하며 원문 YAML/임의 registration record를 클라이언트에서 신뢰하지 않는다.

공용 DTO는 이 작업의 `workspace/management.rs`에서 정의한다. `RegistrationPreview`는 previewId/expiresAt/lookupStatus/검증된 대상/fork 확인 필요 여부를, `ManagedWorkspaceDetail`은 UUID/source/resolved definition/provenance/freshness/target errors를 갖는다. 작업 3의 TypeScript 모델은 이 wire 계약을 그대로 따른다. 현재 registry record만으로 최신 정의나 대상 접근 허용을 표현하지 않는다.

- [x] `confirmation_rereads_the_same_source`: 확인 직전 기본 브랜치를 다시 읽어 UUID·출처 ID·SHA·설정 fingerprint가 같을 때만 registry 저장.
- [x] `changed_expired_or_cancelled_preview_does_not_register`: 원격 변경·만료·취소·로그아웃·다른 계정이면 무등록.
- [x] `fork_and_duplicate_identity_require_explicit_resolution`: fork 주의 확인은 필요할 때만 제공. 다른 출처의 같은 UUID는 차단, 같은 출처 재등록은 기존 항목 반환.
- [x] `lookup_failure_is_not_missing`: missing/invalid/unavailable/empty_repository 상태를 그대로 반환. 이 단계는 clone/GitHub 쓰기 없음.
- [x] 검증: 관리 서비스·command 테스트 포함 Rust 전체 759 PASS/1 ignored, doctest 2 PASS, Clippy 및 Rust 1.88 검사 PASS. 인증 실패 테스트의 write는 즉시 실패하도록 검증.

**완료:** 조회 → 대상 확인 → 명시적 등록이 backend에서 성립한다.

## 작업 3. 실제 관리 gateway와 워크스페이스 가져오기 UI

**Files:** 새 `src/features/workspace-management/{model.ts,WorkspaceManagementGateway.ts,WorkspaceImportDialog.tsx}`, 새 `src/infrastructure/workspace-management/TauriWorkspaceManagementGateway.ts`, `WorkspaceSetupFlow.tsx`, 테스트용 Fake gateway.

**Interfaces:** gateway `previewRegistration`, `confirmRegistration`은 작업 2 wire 계약에 대응한다. 등록 완료 이벤트만 기존 작업 맥락 갱신에 연결한다.

- [x] `import_only_registers_after_confirmation`: 저장소 검색/주소 입력 → 조회 → 대상 확인 → 등록. 취소하면 등록 0회.
- [x] `import_errors_preserve_input`: 잘못된 설정·접근 실패·중복·만료에서 입력과 기존 연결 유지.
- [x] 가져오기는 목록에만 배치한다. 상세 페이지에 중복 버튼을 넣지 않는다. fake selector는 제품 화면에 넣지 않는다.
- [x] 검증: 해당 테스트 포함 Vitest 전체 907 PASS, `pnpm build`의 TypeScript 검사·제품 빌드 PASS. 기존 onboarding 교체는 작업 5·12에서 진행한다.

**완료:** 가짜 시안이 아니라 실제 API로 워크스페이스를 등록할 수 있다.

## 작업 4. 설정 목록·상세·명시적 새로고침

**Files:** 새 `workspace/management_read.rs`, `WorkspaceManagementPage.tsx`, `WorkspaceDetail.tsx`, `src/pages/SettingsPage.tsx`, gateway와 Tauri commands.

**Interfaces:** `list_managed_workspaces() -> ManagedWorkspaceSummary[]`; `read_managed_workspace(workspaceId) -> ManagedWorkspaceDetail`. 상태는 live/stale/unavailable/legacy를 구분한다. 캐시는 표시용이며 최신 원본/쓰기 권한으로 사용하지 않는다.

작업 2의 DTO를 재사용하고 `ManagedWorkspaceSummary`에는 UUID/이름(미조회 시 null)/source/조회 상태/legacy 여부만 둔다. 첫 버전의 마지막 성공 결과는 관리 서비스의 메모리 캐시에 보관한다. 앱 재시작 후 원격 조회가 실패하면 저장소 참조만 보여 주고 이전 정상 상세를 만들어내지 않는다. 영속 상세 캐시 추가는 이번 계획에 포함하지 않는다.

- [x] 목록·상세용 DTO에 이름·기준 저장소·문서/코드·보드·기본 보드·출처 SHA·조회 시각·대상별 오류를 포함한다. 원문 YAML은 기본 UI에 출력하지 않는다.
- [x] `refresh_updates_only_the_requested_workspace`: 첫 진입/등록/명시적 새로고침/저장 후에 조회. 렌더·포커스마다 조회하거나 편집 중 자동 덮어쓰기하지 않음.
- [x] `unavailable_is_not_an_empty_workspace`: 실패 시 마지막 표시값은 stale로 구분. 재시작 후 캐시가 없으면 기준 저장소와 재시도만 표시하고 정상 데이터로 가장하지 않음.
- [x] Workspaces 카테고리와 breadcrumb → 이름의 상세 화면을 연결한다. 기존 외부 연결·작업 방식·화면·AI·앱 정보 메뉴를 유지한다.
- [x] 검증: settings regression·목록/상세 포함 Vitest 전체 907 PASS, Chromium Storybook 전체 176 PASS. 행 좌측 정렬·공통 높이·overflow·다이얼로그 크기와 간격 검사 포함. 실제 네이티브 앱의 팀 데이터 검증은 작업 13에서 진행한다.

**완료:** 실제 연결 정보를 앱에서 읽고 새로고침할 수 있다. 편집·저장은 아직 노출하지 않는다.

## 작업 5. 앱과 MCP의 등록 해석 일치

**Files:** 새 `workspace/registered_context.rs`, `automation/mcp_workspace.rs`, `automation/mcp_sdk.rs`, `commands/docs_repository.rs`, `ActiveProjectProvider.tsx`.

**Interfaces:** `resolve_registered_workspace(id) -> RegisteredWorkspaceContext`를 앱·MCP가 공용 사용한다. 기존 공용 공유 정의 조회기를 호출한다. 미등록 legacy는 기존 읽기 경로를 유지하되 자동 이관하지 않는다.

**현재 진행:** 사이드바 목록·명시적 선택·현재 저장소 조회·문서 runtime까지 공용 등록 정의에 연결했다. 원격 설정 저장소와 문서 저장소가 달라도 로컬 YAML 없이 문서를 읽는다. 선택 전 자동 활성화하지 않으며, 선택 실패는 이전 맥락을 보존한다. 등록 항목의 문서 복제본이 누락되면 부분 활성화/자동 clone 대신 오류를 반환한다. 전환·등록 해제·설정/규칙 변경 시 이전 문서 세션을 차단하고, 무관한 원본 커밋만 변경된 경우 세션은 유지한다. 임시 설정·가짜 GitHub·실제 로컬 Git/문서 runtime·SDK 및 Storybook으로 검증했다. Rust 776 PASS/1 ignored, 프론트 전체 910 PASS, Chromium 177 PASS, Clippy·Rust 1.88 검사·제품 빌드 PASS. 실사용 앱/외부 MCP 재실행 검증은 작업 13에서 진행하며 이번에는 실제 설정·GitHub 데이터를 변경하지 않았다.

- [x] `app_and_mcp_resolve_the_same_registered_definition`: 같은 등록/고정 SHA에 UUID·저장소·보드·규칙·fingerprint 일치.
- [x] `removed_registration_never_falls_back`: tombstone ID·별칭은 앱/MCP 모두 차단. 남아 있는 구형 키로 부활하지 않음. 구형 편집 API도 등록 별칭을 변경하지 못함.
- [x] `session_selection_does_not_change_other_clients`: MCP 호출별 workspaceId와 앱 선택을 서로 덮어쓰지 않음. 앱이 legacy 대상으로 전환해도 이미 실행 중인 MCP의 기본 UUID는 유지됨.
- [x] `changed_or_unavailable_source_blocks_writes`: 변경된 연결은 재확인 전까지 쓰기를 차단. source 최신성 실패를 로컬 clone으로 대체하지 않음. 활성 조회 실패 시 문서 guard도 무효화.
- [x] Project 0개는 문서 조회 가능/보드 미연결, 복수 보드 기본 없음은 명시적 선택 요구. 새 MCP 도구를 불필요하게 추가하지 않는다.
- [x] 검증: registry·공용 resolver·MCP 승인/중복 방지·문서 runtime 전체 회귀 PASS. 사이드바 직접 클릭, 다중 문서 목록·검색·본문·별도 읽기에서 제외 경로 차단까지 확인.

**완료:** 앱에서 등록한 동일 워크스페이스를 외부 MCP에서도 읽는다.

## 작업 6. 편집 모델과 YAML 왕복 보존

**Files:** 새 `workspace/definition_edit.rs`, `features/workspace-management/workspace-edit.ts`, 관련 fixture/tests. 기존 `workspace/model.rs`, `validation.rs` 재사용.

**Interfaces:** `WorkspaceEditDraft`는 기준 커밋/원본 fingerprint와 문서 범위·코드 용도·보드·기본 보드만 편집한다. `prepare_workspace_change(workspaceId, edit) -> ChangePreview`는 서버가 원본에 제한된 변경을 적용하고 다시 파싱·검증한다. `ChangePreview`는 서버 저장 ID, 정확한 변경 전후, proposed YAML digest, 기준 버전을 갖는다.

- [ ] `editing_preserves_unmanaged_yaml_fields`: UUID·담당자·기존 roles·알 수 없는 extension을 보존. 원문 전체를 UI 모델로 재생성하지 않음.
- [ ] `undo_restores_purposes_and_scopes`: 용도/폴더/보드 변경 후 되돌리기가 원래 값 전체를 복구. 실질 변경 없음이면 저장 비활성.
- [ ] `adding_a_document_repo_does_not_replace_existing_repos`: 복수 문서 저장소와 문서/코드 겸용 유지.
- [ ] UI가 표현할 수 없는 YAML은 저장을 차단하고 이유를 반환한다. 원문 보존 불가능한 YAML alias/복잡한 구조도 조용히 재작성하지 않는다.
- [ ] 검증: Rust 모델 왕복 + TS reducer 테스트 — 변경 대상 외 필드 동등, 기존 fixture 모두 PASS.

**완료:** 화면 편집이 기존 설정을 손상시키지 않는 변경안으로 변환된다.

## 작업 7A. 재포함 저장 형식과 구버전 보호

**Files:** `workspace/model.rs`, `workspace/validation.rs`, `workspace/document_scopes.rs`, 새 v2 fixture와 호환 테스트. 관련 형식 설명 문서.

**Interfaces:** 새 폴더 규칙의 논리 계약은 `FolderScopeRule { path, action: include | exclude }`다. 경로는 저장소 기준이며 `.`은 전체를 뜻한다. 재포함 규칙을 쓰는 설정은 `schema_version: 2`로 구분하고 v1의 `exclude`에 몰래 다른 의미를 부여하지 않는다. v2도 UUID·저장소·보드 등 편집 대상 밖 정보를 보존한다.

- [ ] 먼저 v2 YAML 예제·필드 위치·검증 오류·v1 변환 fixture를 확정하고 앱/MCP 공통 DTO에 반영한다. 필드가 정해지기 전 UI 저장을 먼저 구현하지 않는다.
- [ ] `most_specific_ancestor_rule_wins`: `docs 포함 → docs/private 제외 → docs/private/public 포함`일 때 public 하위만 다시 조회 가능. 더 깊은 제외도 같은 규칙을 적용한다.
- [ ] 경로 깊이는 문자열 길이가 아니라 폴더 구성요소로 비교한다. Git 경로의 대소문자를 유지하고 `docs/private-other`는 `docs/private` 규칙에 해당하지 않는다. 일치 규칙 없으면 제외, 같은 경로의 상충/중복 규칙은 검증 오류로 처리한다. 배열 순서에 따라 허용 범위가 바뀌지 않는다.
- [ ] `v1_conversion_preserves_effective_access`: v1은 기존의 ‘제외 우선’ 의미로 계속 읽는다. v2 변환 시 기존에 제외됐던 하위 root를 새 재포함으로 오인하지 않으며 변환 전후 조회 범위가 같다. unknown 필드를 보존할 수 없으면 자동 변환을 차단한다.
- [ ] `v1_clients_reject_reinclusion_configuration`: v2를 모르는 앱/MCP가 전체/일부만 조용히 조회·저장하지 않고 버전 미지원으로 거절하는지 확인한다. 기존 v1은 자동 rewrite하지 않으며 재포함을 처음 저장할 때 버전 변경을 변경 확인에 포함한다.
- [ ] 검증: 파서·검증·직렬화 왕복·v1/v2 호환 테스트 — 모두 PASS.

**완료:** 재포함을 손실 없이 저장하고 구버전이 잘못 해석하지 않는다.

## 작업 7B. 앱·MCP의 공용 폴더 판정 연결

**Files:** `workspace/document_scopes.rs`, `documents/{collection,reader,discovery,indexer,cache,runtime}.rs`, `commands/documents.rs`, `automation/mcp_documents.rs`, `automation/mcp_sources.rs`, scope fingerprint 생성부.

**Interfaces:** 공용 `DocumentScopePolicy::allows_path(repositoryPath) -> bool`가 v1/v2를 해석한다. 현재 consumer들이 별도 포함/제외 배열로 평탄화해 정보를 잃지 않도록 policy를 전달한다. 최종 파일 접근에는 기존 canonical path·심볼릭 링크·자격증명 경로 검사를 추가로 적용한다.

- [ ] `app_and_mcp_agree_on_reincluded_subtrees`: 동일 저장소/SHA/규칙에서 앱 목록·검색·본문과 MCP 목록·검색·직접 읽기 결과 일치. 재포함한 하위만 허용되고 나머지 제외 경로는 직접 읽기도 거절된다.
- [ ] `all_document_surfaces_enforce_reinclusion`: 별도 문서 창·과거 버전·첨부 자산·PR 미리보기 HTML/CSS에도 같은 판정을 적용한다. 로컬·원격 조회 모두 확인한다.
- [ ] `scope_changes_invalidate_cached_results_and_sessions`: 재포함 추가/삭제를 fingerprint에 반영하고 기존 캐시·인덱스·후속 페이지·문서 세션이 이전 허용 범위를 유지하지 않도록 무효화한다.
- [ ] `logical_reinclusion_cannot_bypass_filesystem_security`: 허용 규칙으로 경로 이탈·심볼릭 링크 탈출·자격증명 차단을 우회할 수 없다. 저장소별 독립 범위와 Windows `/` 경로 규칙을 유지한다.
- [ ] 검증: 공용 정책, 문서 runtime/commands, MCP 회귀 테스트 — PASS. fixture에 포함·제외·재포함·다시 제외와 여러 문서 저장소를 포함한다.

**완료:** 저장한 재포함이 실제 앱·MCP의 모든 관련 조회에서 동일하게 동작한다.

## 작업 7C. 실제 폴더 트리와 재포함 편집

**Files:** 새 `workspace/repository_catalog.rs`, `RepositoryFolderTree.tsx`, `folder-selection.ts`; 기존 GitHub tree API와 문서 범위 판정기 재사용.

**Interfaces:** `list_workspace_repository_folders(workspaceId, repository, commit, cursor) -> FolderPage`. 서버는 저장소 ID·접근 권한·고정 커밋·directory 여부를 검증한다. `FolderPage`는 hasMore/continuation/truncated/오류를 구분한다.

- [ ] `folder_tree_is_bound_to_repository_and_commit`: 실제 트리 조회, 후속 페이지 같은 저장소/SHA. 파일·심볼릭 링크·경로 이탈은 선택 대상에서 제외.
- [ ] `parent_selection_and_child_exclusion_round_trip`: 전체·상위 선택·하위 제외·재선택·부분 체크·재열기/저장 왕복 검증. 짧은 목록은 전부 표시, 긴 목록만 내부 스크롤/검색.
- [ ] `excluded_child_can_reinclude_a_deeper_folder`: 제외된 상위 폴더 아래의 체크박스도 계속 조작 가능. 더 깊은 폴더 선택으로 include 규칙을 만들고 상위는 부분 선택으로 표시한다. 재포함 취소, 더 깊은 재제외, 전체 선택/해제, 상위 재선택 시 하위 예외 초기화까지 고정된 동작으로 테스트한다.
- [ ] `reinclusion_survives_review_save_and_reopen`: 변경 확인에 포함·제외·재포함 전후를 구분해 표시하고 v2 저장 → 재조회 → 트리 재열기에서 동일한 체크·부분 선택 상태를 복구한다. 단순 포함/제외 배열로 평탄화하지 않는다.
- [ ] 상위 폴더 선택으로 하위를 disabled하지 않는다. ‘포함됨’ 문구 없음, 루트 명칭 ‘전체’, 펼침 버튼은 선택 컨트롤과 분리, 다이얼로그 외곽 크기 유지.
- [ ] 검증: 폴더 TS 테스트 + `cargo test --lib document_scopes` + UI browser 테스트 — PASS.

**완료:** 실제 폴더에서 재포함까지 편집하고 화면·저장·재조회 범위가 같다. 7A·7B가 끝나기 전 UI만 완료 처리하지 않는다.

## 작업 8. 저장소 추가·용도·해제 편집 UI

**Files:** 새 `WorkspaceRepositoriesSection.tsx`, `RepositoryEditDialog.tsx`, `RepositoryPicker.tsx`; 기존 저장소 검색 API/gateway 재사용.

- [ ] `repository_edits_remain_local_until_save`: 추가·문서/코드 용도·폴더·해제를 하나의 draft에 모으고 아직 GitHub 호출 없음.
- [ ] `existing_code_roles_survive_document_edits`: 화면의 문서/코드 선택이 기존 세부 역할을 삭제하지 않음. 마지막 문서 저장소 제거 등 현 스키마가 허용하지 않는 상태는 검증 오류이며 자동 보정하지 않음.
- [ ] 한 줄 이름+용도 chip, 편집/외부 링크 아이콘, 행 구분, 변경 색상·기호와 고정 액션 열, 되돌리기를 시안과 일치시킨다.
- [ ] 검증: Vitest + 기본/추가/삭제/수정/긴 이름 Storybook 직접 클릭·정렬 검사 — PASS.

**완료:** 저장소 편집이 실제 draft/gateway를 사용한다.

## 작업 9. 보드 추가·제거·팀 기본 편집 UI

**Files:** 새 `WorkspaceBoardsSection.tsx`, `BoardPicker.tsx`; 기존 GitHub Project 검색·확인 API, 작업 6 draft 재사용.

- [ ] `board_edits_share_the_repository_draft`: 저장소 변경과 같은 변경안에 보드 추가·제거·기본 변경을 축적.
- [ ] `default_board_is_explicit_and_unique`: 현재 기본은 chip만, 나머지는 기본 지정 버튼. 첫 항목을 임의 기본으로 추측하지 않음. 기본 보드 제거는 새 기본 지정 또는 명시적 기본 없음으로 처리.
- [ ] 보드 없음·검색 권한 실패·잘못된 Project ID·다른 workspace의 응답 지연을 각각 검사한다. 개인 기본 설정 키는 변경하지 않음.
- [ ] 검증: 보드 Vitest + 저장소/보드 공통 액션 열의 기호·버튼 유무 정렬 browser 테스트 — PASS.

**완료:** 보드 편집과 저장소 편집을 한 번에 저장할 준비가 된다.

## 작업 10. 변경 확인 → 조건부 직접 저장 → 결과 복구

**Files:** 새 `workspace/definition_save.rs`, `workspace/management_journal.rs`, `WorkspaceChangeDialog.tsx`; `github/client.rs`, 관리 commands/gateway.

**Interfaces:** `apply_workspace_change(changePreviewId, requestId) -> SaveOutcome`; 결과는 `saved | conflict | denied | failed | unknown`으로 구분한다. mutation에는 등록된 source ID와 기본 브랜치, 서버 보관 변경안만 사용한다. `clientMutationId`를 중복 방지 보장으로 취급하지 않는다.

- [ ] `review_matches_the_exact_saved_payload`: 확인 화면의 변경 전/후와 서버가 보관한 YAML digest 일치. 확인 뒤 수정/취소/다른 대상 변경은 기존 preview를 무효화.
- [ ] `concurrent_head_change_does_not_overwrite`: 저장 직전 재조회 + GitHub `createCommitOnBranch.expectedHeadOid`로 경쟁 시점까지 원자적으로 충돌 차단. 같은 head 검사 없는 REST 파일 덮어쓰기나 force update는 사용하지 않음.
- [ ] `save_is_one_commit_for_all_changes`: 문서·코드·폴더·보드를 설정 파일 한 번의 조건부 commit으로 저장. 관련 없는 파일은 변경하지 않음.
- [ ] `protected_branch_and_permission_denial_never_fall_back_to_pr`: 보호·권한 오류 표시, 편집 유지. PR 생성·권한 확장·자동 우회 없음.
- [ ] `retry_after_lost_response_does_not_create_another_commit`: requestId+대상+기준 SHA+payload digest를 로컬 journal에 기록. 성공 재호출은 같은 결과, 다른 payload 재사용 거절. timeout/로컬 기록 실패는 결과 미확인으로 처리하고 원격 commit 표식·내용을 읽어 조정한 뒤에만 결과 확정. 불명확하면 자동 재쓰기 금지.
- [ ] `remote_success_local_update_failure_is_not_reported_as_unsaved`: GitHub 성공과 로컬 등록 fingerprint 갱신 실패를 분리 표시. 재시도는 남은 로컬 갱신만 수행.
- [ ] 저장 성공 후 해당 source를 재조회하고 앱·MCP에 새 fingerprint를 제공한다. 기존 문서 세션은 stale 처리·새 세션으로 전환하며 로컬 dirty clone을 강제 reset하지 않음.
- [ ] 검증: fake transport의 정상/409 상당 충돌/403/네트워크/응답 유실/재시작 테스트, UI 편집 보존과 재확인 테스트 — PASS.

**완료:** 실제 저장 API까지 연결되고, 성공/충돌/실패/미확인이 구분된다.

API 근거: [GitHub createCommitOnBranch 및 expectedHeadOid](https://docs.github.com/en/graphql/reference/commits). 서버가 기대하는 브랜치 HEAD를 mutation에 지정한다. 이 API 선택은 개발자의 구현 제안이며, 팀 브랜치 정책을 우회하는 권한은 아니다.

## 작업 11. 설정 저장소 변경·이 기기에서 해제

**Files:** 새 `WorkspaceSourceDialog.tsx`, `WorkspaceDisconnectDialog.tsx`; `management.rs`, `workspace_registry.rs`, 관리 gateway.

- [ ] `source_replacement_requires_matching_workspace_identity`: 새 저장소 조회 → 기존/새 대상 비교 → 확인. 같은 UUID의 출처 이전만 별도 승인된 교체로 처리하고 다른 UUID는 별도 워크스페이스 가져오기로 안내.
- [ ] `source_change_preserves_aliases_and_clone_paths`: 출처 변경 시 UUID/별칭·개인 경로·다른 등록 유지. 새 저장소를 선택했다고 원래 YAML을 복사하거나 수정하지 않음.
- [ ] `disconnect_is_local_and_survives_restart`: 등록 해제만 수행하고 GitHub 자원·clone·dirty 파일·journal 유지. 활성 항목 해제 시 선택 화면, 해제 별칭으로 진행 중 쓰기 차단.
- [ ] 검증: 서비스·UI·MCP 재시작 회귀 — PASS.

**완료:** 설정 원본 변경과 로컬 등록 해제를 혼동 없이 처리한다.

## 작업 12. 설정 파일 없는 저장소의 최초 설정

**Files:** 새 `WorkspaceDefinitionForm.tsx`, `workspace/definition_setup.rs`; 작업 2 등록·작업 10 조건부 저장 재사용.

- [ ] `only_verified_missing_can_start_setup`: 정확히 missing일 때만 생성, invalid/권한/네트워크/빈 저장소는 해당 오류/해결 행동.
- [ ] `setup_preserves_uuid_and_requires_confirmation`: 이름·문서 저장소·선택적 코드/보드로 초안 작성. UUID는 편집 중 고정, 미리보기·취소는 원격 쓰기 0.
- [ ] `concurrent_config_creation_is_not_overwritten`: 저장 전 여전히 파일 없음과 같은 branch head 확인. 누군가 먼저 생성했으면 기존 정의 확인 흐름으로 전환. 기존 YAML 자동 덮어쓰기 금지.
- [ ] 생성도 확인 후 직접 저장하며 PR 대기를 넣지 않는다. 기본 브랜치 없는 빈 저장소를 앱이 임의 초기화하지 않음. 저장 성공 후 별도 등록 확인을 거친다.
- [ ] 검증: 생성/취소/권한/경쟁 생성/응답 유실 통합 fixture — PASS.

**완료:** 설정 있는 팀과 없는 팀 모두 앱에서 시작할 수 있다. 실제 원격 생성 테스트는 별도 승인한다.

## 작업 13. 전체 흐름·실제 화면·호환 검증

**Files:** `WorkspaceManagementPage.stories.tsx`, 관리 기능 테스트, `tests/visual/workspace-management.spec.ts`, 관련 사용 안내.

- [ ] 가져오기 → 확인 → 등록 → 목록/상세 → 저장소·폴더·보드 수정 → 변경 확인 → 저장 → 앱/MCP 재조회의 통합 테스트. 폴더는 `docs 포함 → docs/private 제외 → docs/private/public 재포함`을 실제 저장·재열기하고 private의 다른 문서는 계속 차단되는지 확인한다.
- [ ] 취소·저장 실패·충돌·최신 내용 확인·다시 저장·해제 후 재시작을 각각 실행한다. 충돌 후 자동 병합/자동 재승인하지 않음.
- [ ] 390/1024/1440px에서 실제 클릭: 다이얼로그 잘림/스크롤, 한 줄 말줄임, 긴 경로, 행 정렬, 기호 위치, 버튼 유무, 폴더 확장·체크, 타이포 위계 확인. DOM 검사만으로 화면 검증을 대체하지 않는다.
- [ ] 키보드·포커스 복구·dialog label·오류 announcement와 기존 Settings 카테고리 회귀 검사.
- [ ] Rust 전체 테스트·Clippy·Rust 1.88·rustfmt, 프론트 전체 테스트·tsc·build, Storybook·smoke·visual 검증.
- [ ] Windows/macOS CI 확인. 외부 Codex 읽기는 등록 운영 연결 후 다시 확인. Claude 실제 연결은 보류 상태를 유지하며 완료로 기록하지 않는다.
- [ ] 기능/검증/미검증 범위를 분리 보고. 실제 팀 설정 변경 없이 검증한 범위를 명시하고, 사용자 승인 후에만 커밋·PR을 진행한다.

**완료:** 시안이 아닌 운영 기능의 완료 기준을 충족한다.

## 중간 확인 지점

| 시점 | 사용자가 확인할 결과 |
|---|---|
| 작업 1–3 후 | 기존 설정을 보존하며 실제 저장소에서 등록 가능 |
| 작업 4–5 후 | 실제 상세 화면과 앱/MCP 연결 정보 일치 |
| 작업 7A–7B 후 | 새 형식과 공용 판정으로 포함·제외·재포함이 앱/MCP에서 동일하게 동작 |
| 작업 6–9 후 | 실제 저장소·폴더(재포함 포함)·보드로 편집하고 변경 전후 확인 가능. 원격 저장은 아직 비활성 |
| 작업 10 후 | 확인 후 직접 저장, 충돌/실패/재시도 처리 가능 |
| 작업 11–12 후 | 출처 이전·해제·최초 설정까지 사용 가능 |
| 작업 13 후 | 실제 화면과 전체 회귀·CI를 확인한 뒤 PR 준비 |

## 확정된 폴더 범위 — 2026-11-28

사용자가 시안에서 합의한 재포함을 이번 범위에 포함하도록 명시했다. **상위 포함 → 하위 제외 → 더 깊은 폴더 재포함 → 필요하면 다시 제외**를 저장 형식·앱·MCP·관리 UI에서 끝까지 지원한다. 재포함을 후속 기능으로 미루는 이전 제안은 폐기한다.

## 계획 자체 점검

- 등록 DTO/서버 미리보기(2) → gateway(3) → 상세(4) → 운영 해석(5) 순서이며, 등록 record를 권한·최신 정의로 오인하지 않는다.
- 편집 모델/YAML 보존(6) → 재포함 형식·호환성(7A) → 공용 판정/모든 조회 연결(7B) → 실제 트리 편집(7C) → 저장소/보드 UI(8–9) → 서버 검토/조건부 저장(10) 순서다. 저장 API 전에는 제품 저장 동작을 활성화하지 않는다.
- 출처 변경/해제(11)는 registry와 동일한 등록 검사를 사용하고, 최초 생성(12)은 조건부 저장·중복 방지(10)를 재사용한다.
- 현재 등록 모듈의 테스트 통과를 앱·MCP 등록 기능 완료로 계산하지 않는다. 재포함은 확정 범위이며 형식·공용 판정·트리·저장 후 실제 조회 테스트를 모두 통과해야 완료다.
