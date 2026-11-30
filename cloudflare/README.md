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
