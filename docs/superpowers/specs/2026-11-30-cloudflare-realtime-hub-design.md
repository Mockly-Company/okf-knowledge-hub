# Cloudflare 실시간 허브 설계 (PR 알림 · 팀 워크스페이스 공유 · 워크스페이스 팀 채팅)

- **작성일**: 2026-11-30
- **브랜치**: `feat/cloudflare-realtime-hub`
- **범위**: 1단계(PR Webhook 실시간 알림) · 2단계(D1 팀 워크스페이스 레지스트리) · 3단계(워크스페이스별 팀 채팅)

---

## 1. 배경 및 목표

기존 OkHub는 GitHub Polling(5분 주기·포커스 복귀 동기화)과 기기 로컬 설정(`tauri-plugin-store`)에 의존하여 다음 한계가 있었다.

1. **PR 알림 지연**: 팀원이 문서/코드 PR을 올려도 앱이 다음 동기화 주기까지 인지하지 못함.
2. **워크스페이스 연결 반복**: 한 팀원이 기준 저장소(`.okf/workspace.yml`)를 구성해도 다른 팀원은 기준 저장소 URL/이름을 따로 알아와 직접 등록해야 함.
3. **작업 소통 부재**: 워크스페이스 맥락 안에서 팀원과 가볍게 현황을 공유하거나 대화할 공간이 없음.

이 설계는 이미 등록된 **GitHub App**과 **Cloudflare Workers + Durable Objects(WebSocket Hibernation) + D1**을 결합해 세 가지를 단일 실시간 허브로 통합한다.

---

## 2. 핵심 아키텍처 및 보안 경계

1. **GitHub 토큰 격리 유지**
   - `tauri.conf.json`의 CSP(`connect-src ipc: http://ipc.localhost`)는 변경하지 않는다.
   - WebView(React)는 Cloudflare에 직접 네트워크 연결하지 않으며, 모든 HTTPS/WebSocket 통신은 Tauri Rust 백엔드가 수행한다.
   - GitHub 사용자 액세스 토큰(`ghu_...`)은 로컬 키링 → Rust → Cloudflare `POST /api/auth/exchange` 인증 교환에만 사용되며, 이후 요청과 WebSocket은 단기 HS256 세션 JWT(기본 15분 TTL, 만료 60초 전 자동 재교환)만 사용한다.

2. **멀티테넌트 격리 (`installation_id`)**
   - `POST /api/auth/exchange` 호출 시 Cloudflare Worker는 GitHub `GET /user`와 `GET /user/installations`를 조회해 사용자가 실제로 접근 권한을 가진 `installationIds` 목록을 세션 JWT 클레임에 기록한다.
   - 모든 워크스페이스·알림·채팅·WebSocket 엔드포인트는 요청 대상 `installationId`가 JWT 클레임의 `installationIds`에 포함되는지 검증하며, 불일치 시 `403 Forbidden`을 반환한다.

3. **`.okf/workspace.yml` 단일 정본 원칙**
   - D1 `workspace_registry`는 팀원이 접근 가능한 워크스페이스를 **자동으로 발견·합류하게 해주는 디렉터리/메타 캐시**로만 사용한다.
   - 실제 워크스페이스 정의(문서 저장소, 코드 저장소, 폴더 규칙, Project 보드)의 정본은 계속 기준 저장소의 `.okf/workspace.yml`이며, 기존 로컬/MCP 동작과 충돌하지 않는다.

4. **단계별 기능 구성**
   - **1단계 (PR 실시간 알림)**: GitHub App Webhook(`POST /webhooks/github`) → `X-Hub-Signature-256` 상수시간 검증 → `delivery_id` 멱등 저장(`pr_notifications`) → `installation:<id>` Durable Object 브로드캐스트 → Rust WebSocket 수신 → **OS 네이티브 알림** + 대시보드/보드 React Query 캐시 즉시 무효화 + 앱 내 알림 토스트.
   - **2단계 (팀 워크스페이스 공유)**: 워크스페이스 등록·수정 시 메타데이터를 `PUT /api/workspaces/:workspaceId`로 발행 → 다른 팀원은 설정 > Workspaces의 "팀에서 공유된 워크스페이스"에서 원클릭 "가져오기"로 기존 `.okf/workspace.yml` 미리보기·등록 흐름 실행.
   - **3단계 (워크스페이스 팀 채팅)**: 워크스페이스당 채팅방 1개(`chat_messages` + `chat_read_cursors`). PR 알림은 채팅방에 섞지 않고 기존 알림/토스트로 분리하며, 채팅방 진입·메시지 수신 시 읽음 커서를 갱신하고 사이드바 "팀 채팅" 탭에 안 읽음 배지를 표시한다.

---

## 3. 데이터 모델 (Cloudflare D1)

`cloudflare/migrations/0001_init.sql`:

- `workspace_registry`: `workspace_id (PK)`, `installation_id`, `base_repository_id`, `base_repository_full_name`, `name`, `docs_repository_full_name`, `project_title`, `updated_by_login`, `updated_at`
- `pr_notifications`: `id (PK)`, `delivery_id (UNIQUE)`, `installation_id`, `repository_id`, `repository_full_name`, `pr_number`, `action`, `title`, `url`, `author_login`, `author_avatar_url`, `is_draft`, `created_at`
- `chat_messages`: `id (PK)`, `workspace_id`, `installation_id`, `author_id`, `author_login`, `author_avatar_url`, `body`, `created_at`
- `chat_read_cursors`: `(workspace_id, user_id) (PK)`, `last_read_message_id`, `last_read_at`

---

## 4. API 및 WebSocket 프로토콜

- `GET /health`: 헬스체크
- `POST /webhooks/github`: GitHub App Webhook (`ping`, `pull_request`, `pull_request_review`)
- `POST /api/auth/exchange`: `{ githubAccessToken }` → `{ sessionToken, expiresAt, user, installationIds }`
- `GET /api/workspaces`: 접근 가능한 팀 공유 워크스페이스 목록
- `PUT /api/workspaces/:workspaceId`: 공유 워크스페이스 메타 등록/갱신
- `DELETE /api/workspaces/:workspaceId?installationId=...`: 공유 목록에서 제거
- `GET /api/notifications?since=&limit=`: 최근 PR 알림 조회
- `GET /api/workspaces/:workspaceId/chat?installationId=&before=&limit=`: 커서 기반 채팅 내역 조회
- `POST /api/workspaces/:workspaceId/chat`: 채팅 메시지 전송(최대 2,000자) 및 DO 팬아웃
- `PUT /api/workspaces/:workspaceId/chat/read`: 읽음 커서 갱신
- `GET /api/chat/unread`: 워크스페이스별 안 읽음 메시지 수 집계
- `GET /api/realtime/ws?installationId=<id>`: Bearer JWT 검증 후 Durable Object WebSocket 업그레이드

WebSocket 서버 프레임:
- `{"type":"connected","installationId":...}`
- `{"type":"pr_notification","notification":{...}}`
- `{"type":"chat_message","message":{...}}`
- `{"type":"pong","ts":...}`

---

## 5. 배포 시 필요한 외부 설정 (사용자 시크릿)

1. Cloudflare D1 데이터베이스 생성 및 `wrangler.toml` `database_id` 기입 + 마이그레이션(`wrangler d1 migrations apply okhub-realtime-hub --remote`)
2. Worker 시크릿 설정(`wrangler secret put`):
   - `GITHUB_WEBHOOK_SECRET` (GitHub App Webhook secret)
   - `SESSION_JWT_SECRET` (`openssl rand -hex 32` 등 32바이트 이상 랜덤 비밀키)
3. GitHub App 설정:
   - Webhook URL: `https://<worker-subdomain>.workers.dev/webhooks/github`
   - Webhook Events: `Pull request`, `Pull request review` 구독
4. OkHub 앱 설정 > 외부 연결 > "Cloudflare 실시간 허브"에 Worker URL 입력(또는 빌드 시 `OKHUB_REALTIME_HUB_URL` 주입).
