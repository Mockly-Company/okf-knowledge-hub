# OkHub Cloudflare Realtime Hub

Cloudflare Workers + Durable Objects (WebSocket Hibernation) + D1 기반의 OkHub 실시간 허브입니다.

## 기능
- **GitHub App Webhook (`POST /webhooks/github`)**: `pull_request` / `pull_request_review` 이벤트를 서명 검증·멱등 저장 후 연결된 앱으로 실시간 전송
- **팀 워크스페이스 레지스트리 (`/api/workspaces`)**: D1에 팀 공유 워크스페이스 메타데이터를 저장해 팀원이 원클릭으로 가져올 수 있게 제공 (`.okf/workspace.yml` 정본 유지)
- **워크스페이스 팀 채팅 (`/api/workspaces/:workspaceId/chat`)**: 워크스페이스당 채팅방 1개 + 읽음 커서 + 실시간 WebSocket 브로드캐스트

## 배포 절차

```bash
cd cloudflare
pnpm install

# 1. D1 생성 및 wrangler.toml의 database_id 갱신
npx wrangler d1 create okhub-realtime-hub
npx wrangler d1 migrations apply okhub-realtime-hub --remote

# 2. 필수 시크릿 등록
npx wrangler secret put GITHUB_WEBHOOK_SECRET
npx wrangler secret put SESSION_JWT_SECRET

# 3. Worker 배포
pnpm run deploy
```

## GitHub App 설정
- **Webhook URL**: `https://<your-worker>.workers.dev/webhooks/github`
- **Webhook secret**: 위에서 등록한 `GITHUB_WEBHOOK_SECRET`
- **Subscribe to events**: `Pull request`, `Pull request review`

## Dev / Prod 환경 분리
- **개발 실행(`pnpm tauri dev`)**: 별도 환경변수 없이 자동으로 `OkHub DEV for Mockly` (`Iv23liyngSBIJkAS6iqq`)와 dev Worker(`https://okhub-realtime-hub-dev.okhub-realtime-hub.workers.dev`)를 사용합니다.
- **배포 빌드(`pnpm tauri build` / Release)**: 별도 환경변수 없이 자동으로 `OkHub for Mockly` (`Iv23liwme4YWGbzRMNxH`)와 운영 Worker(`https://okhub-realtime-hub.okhub-realtime-hub.workers.dev`)를 사용합니다.
- **dev 백엔드 배포**: `cd cloudflare && pnpm run deploy:dev` (`wrangler.dev.toml` 사용, D1 마이그레이션 추가 시 `pnpm run d1:migrate:dev`)
- **권한 권장사항**: 운영(`okhub-realtime-hub`)과 dev(`okhub-realtime-hub-dev`)가 같은 Cloudflare 계정(`b22edb6831e7b56a5ac60523eaf7c10c`)을 사용하므로, 일반 백엔드 배포(`pnpm run deploy:dev`)용으로는 팀원에게 **`okhub-realtime-hub-dev` 1개만 지정한 Scoped API Token (`Workers Scripts: Edit`)** 발급을 권장합니다. `D1: Edit` 권한은 계정 전체 D1(운영 `mockly-hub` 포함)에 적용되므로 `pnpm run d1:migrate:dev`는 계정 관리자가 실행하거나, R2/D1 바인딩 생성이 끝난 뒤 `deploy:dev`만 팀원 토큰으로 수행하세요.
