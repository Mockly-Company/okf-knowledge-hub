# 폴더 규칙·YAML 버전 계약

## 구현 범위

워크스페이스 설정 관리 계획의 작업 2에 해당한다. 실제 설정 파일을 변경하거나 자동 이관하지 않는다. 앱/MCP 전체 조회 경로 연결은 작업 3이다.

| 버전 | 형식 | 판정 |
|---|---|---|
| v1 | `roots`와 각 root의 `exclude` | 하나라도 제외한 경로는 다른 root가 겹쳐도 제외 |
| v2 | 저장소별 `rules`의 `include`/`exclude` | 해당 경로와 일치하는 가장 깊은 폴더 규칙이 우선 |

## v1: 기존 설정 의미 유지

```yaml
schema_version: 1
workspace:
  id: d5b90530-6041-47e3-a348-2bff3642d5fb
  name: Example
documents:
  roots:
    - path: docs
      exclude: [docs/private]
    - path: docs/private/public
```

`docs/private/public`이 별도 root라도 여전히 제외된다. 이번 구현이 이를 재포함으로 바꾸지 않는다. 기존 단일 저장소/복수 저장소 형식은 계속 지원한다.

## v2: 명시적인 포함·제외·재포함

```yaml
schema_version: 2
workspace:
  id: d5b90530-6041-47e3-a348-2bff3642d5fb
  name: Example
documents:
  repositories:
    - repository: {id: R_DOCS, full_name: team/docs}
      rules:
        - {path: docs, action: include}
        - {path: docs/private, action: exclude}
        - {path: docs/private/public, action: include}
        - {path: docs/private/public/secret, action: exclude}
```

- `docs/readme.md`: 포함.
- `docs/private/internal.md`: 제외.
- `docs/private/public/readme.md`: 재포함.
- `docs/private/public/secret/key.md`: 다시 제외.
- 일치하는 규칙이 없으면 제외한다. 규칙의 배열 순서로 결과가 바뀌지 않는다.
- 깊이는 경로 구성요소로 비교한다. `docs/private-other`는 `docs/private`의 하위가 아니다.
- `.`은 저장소 전체를 뜻한다. 경로 대소문자를 유지하고 역슬래시는 `/`로 정규화한다.
- 저장소 밖 절대 경로·드라이브 경로·`..`·빈 경로·NUL은 거절한다.
- 한 저장소에서 같은 정규화 경로의 중복 규칙은 같은 action이어도 거절한다.
- `action`은 `include` 또는 `exclude`만 허용하며, 하나 이상의 include 규칙이 필요하다.
- v2에서는 기존 `documents.repository`, `documents.roots`, 각 저장소의 `roots`를 함께 쓰지 않는다. 빈 목록이나 null도 혼합 형식으로 거절한다.
- v1에서는 `rules`를 null을 포함해 거절한다. 잘못된 새 규칙을 확장 메타데이터처럼 무시하지 않는다.

## 명시적 변환

`WorkspaceDocument::to_v2_for_editing(source)`는 원본을 바꾸지 않고 새로운 메모리 값을 반환한다.

- 기존의 ‘제외 우선’ 결과를 보존한다. 제외 안에 있던 nested root를 새 include 규칙으로 살리지 않는다.
- 원본 저장소가 생략된 v1은 전달받은 기준 저장소를 명시적인 저장소 참조로 옮긴다.
- UUID·저장소 ID·코드 역할·담당자·보드·알 수 없는 확장 필드는 보존한다.
- root의 추가 필드처럼 새 규칙에 의미를 보존해 옮길 수 없는 값이 있으면 변환을 차단한다.
- YAML 주석/원문 배치를 보존하는 편집·실제 저장 기능은 아직 구현하지 않았다. `to_yaml()`은 모델 직렬화이며 원문 무손실 편집기로 사용하지 않는다.

## 구버전·부분 지원 보호

- `WorkspaceDocument::parse`와 기존 운영용 inspection/공유 조회기는 계속 v1만 허용한다. v2는 기존 `WorkspaceVersionUnsupported` 또는 Invalid 상태로 차단한다.
- 편집 기능만 `WorkspaceDocument::parse_for_editing`을 명시적으로 호출해 v1/v2를 검증한다. 0, 3 이상, 범위를 넘는 버전도 정상 설정으로 받아들이지 않는다.
- 단계 3에서 앱/MCP의 목록·검색·본문·캐시·별도 창 등에 공용 정책을 연결하고 검사한 뒤에만 운영용 v2 지원을 연다.
- 폴더 정책은 파일시스템 권한 부여가 아니다. 경로 이탈·심볼릭 링크·자격증명 차단은 별도 보안 검사로 계속 적용해야 한다.

## 테스트

`folder_contract` 테스트와 `v2_most_specific_rule_wins_without_disabling_descendants`, `v2_contract_is_not_activated_before_all_document_readers_support_it`를 사용한다.

포함/제외/재포함/재제외, 순서 독립성, 경로 경계·대소문자·Windows 구분자, 서로 다른 저장소의 독립 범위, 잘못된 규칙·혼합 형식, 확장 필드 왕복, v1 변환 전후 조회 범위, 운영용 v2 거절을 확인한다. 실제 GitHub 설정에 쓰지 않고 fixture로 실행한다.
