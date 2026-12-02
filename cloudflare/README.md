# OkHub Cloudflare Realtime Hub & Mobile PWA

Cloudflare Workers + Durable Objects (WebSocket Hibernation) + D1 + R2 + Workers Static Assets 기반의 OkHub 실시간 허브 및 모바일 웹앱(PWA) 단일 배포 패키지입니다.

## 기능
- **GitHub App Webhook (`POST /webhooks/github`)**: `pull_request` / `pull_request_review` 이벤트를 서명 검증·멱등 저장 후 연결된 앱으로 실시간 전송
- **팀 워크스페이스 레지스트리 (`/api/workspaces`)**: D1에 팀 공유 워크스페이스 메타데이터를 저장해 팀원이 원클릭으로 가져올 수 있게 제공 (`.okf/workspace.yml` 정본 유지)
- **워크스페이스 팀 채팅 (`/api/workspaces/:workspaceId/chat`)**: 워크스페이스당 채팅방 1개 + WebP 이미지 첨부(R2) + 읽음 커서 + 실시간 WebSocket 브로드캐스트
- **모바일 PWA 호스팅 (`[assets]`) & 브라우저 인증 프록시**:
  - 루트 Vite 빌드 결과물(`../dist`)을 Workers Static Assets로 같은 도메인에서 서빙 (CORS 불필요, iOS/Android 홈 화면 설치 지원)
  - `POST /api/auth/github/device-code`, `POST /api/auth/github/device-token`, `POST /api/auth/github/refresh`: 기존 GitHub App Client ID(`GITHUB_CLIENT_ID` 미설정 시 공식 ID 사용)로 Client Secret 없이 브라우저 Device Flow 로그인 지원
  - `POST /api/realtime/ws-ticket`: 브라우저 `WebSocket` 연결용 30초 단기 티켓 발급

## 팀 채팅 첨부와 반응

- 기존 WebP 업로드는 5 MiB까지 허용하고 인라인으로 표시합니다. 일반 파일은 같은 `POST .../chat/attachments` 경로에 `installationId`와 `fileName`을 넘기고 `application/octet-stream`으로 전송합니다. 일반 파일은 1바이트 이상 10 MiB 이하이며, 파일명은 최대 180 UTF-8 바이트입니다. 일반 파일은 인라인으로 표시하지 않습니다.
- 반응 목록은 `GET .../chat/reactions?installationId=…&messageIds=…`로 읽습니다. 한 요청에는 쉼표로 구분한 메시지 ID를 최대 80개까지 보낼 수 있습니다. `POST .../chat/reactions`에는 `installationId`, `messageId`, `emoji`, `active`를 보내며, 같은 요청을 반복해도 반응이 중복되지 않습니다.
- 일반 파일 하나는 메시지 하나에만 연결할 수 있습니다. 응답을 받지 못해 같은 내용과 첨부로 전송을 반복하면 이미 저장된 메시지를 반환합니다.
- Worker를 배포하기 전에 대상 D1에 `0007_chat_reactions_full_emoji.sql`까지 적용해야 합니다. 이 단계는 기존 반응을 유지하고 전체 이모지를 저장할 수 있게 합니다.

서버 테스트는 Node.js 24에서 `npm test`로 실행합니다. DB 변경 테스트는 임시 SQLite를 사용하며 실제 D1에 접속하지 않습니다.

## 배포 절차

```bash
# 루트와 cloudflare 의존성 설치
pnpm install
cd cloudflare && pnpm install

# 1. D1 생성 및 wrangler.toml의 database_id 갱신
npx wrangler d1 create okhub-realtime-hub
npx wrangler d1 migrations apply okhub-realtime-hub --remote

# 2. 필수 시크릿 등록
npx wrangler secret put GITHUB_WEBHOOK_SECRET
npx wrangler secret put SESSION_JWT_SECRET

# 3. PWA 프론트엔드 빌드 + Worker 단일 배포
pnpm run deploy:pwa
```

## GitHub App 설정
- **Webhook URL**: `https://<your-worker>.workers.dev/webhooks/github`
- **Webhook secret**: 위에서 등록한 `GITHUB_WEBHOOK_SECRET`
- **Subscribe to events**: `Pull request`, `Pull request review`

## Dev / Prod 환경 분리
- **개발 실행(`pnpm tauri dev`)**: 별도 환경변수 없이 자동으로 `OkHub DEV for Mockly` (`Iv23liyngSBIJkAS6iqq`)와 dev Worker(`https://okhub-realtime-hub-dev.okhub-realtime-hub.workers.dev`)를 사용합니다.
- **배포 빌드(`pnpm tauri build` / Release)**: 별도 환경변수 없이 자동으로 `OkHub for Mockly` (`Iv23liwme4YWGbzRMNxH`)와 운영 Worker(`https://okhub-realtime-hub.okhub-realtime-hub.workers.dev`)를 사용합니다.
- **dev 백엔드 배포**: `cd cloudflare && pnpm run deploy:dev` (`wrangler.dev.toml` 사용, D1 마이그레이션 추가 시 `pnpm run d1:migrate:dev`)
- **PWA 포함 dev 배포**: `wrangler.dev.toml`의 `[assets]` 주석을 해제한 뒤 `pnpm run deploy:pwa:dev`를 실행하세요.
- **권한 권장사항**: 운영(`okhub-realtime-hub`)과 dev(`okhub-realtime-hub-dev`)가 같은 Cloudflare 계정(`b22edb6831e7b56a5ac60523eaf7c10c`)을 사용하므로, 일반 백엔드 배포(`pnpm run deploy:dev`)용으로는 팀원에게 **`okhub-realtime-hub-dev` 1개만 지정한 Scoped API Token (`Workers Scripts: Edit`)** 발급을 권장합니다. `D1: Edit` 권한은 계정 전체 D1(운영 `mockly-hub` 포함)에 적용되므로 `pnpm run d1:migrate:dev`는 계정 관리자가 실행하거나, R2/D1 바인딩 생성이 끝난 뒤 `deploy:dev`만 팀원 토큰으로 수행하세요.

## Cloudflare Workers Builds 자동 배포 (Git 연동)
GitHub Secrets에 Cloudflare API 토큰을 저장하지 않고, Cloudflare 대시보드(`Workers & Pages → okhub-realtime-hub → Settings → Build`)에서 GitHub 저장소를 직접 연동해 자동 배포합니다.
- **Production branch**: `main` (**프리뷰 브랜치용 빌드**: Off)
- **Root directory**: `/`
- **Build command**: `pnpm build && cd cloudflare && pnpm install --frozen-lockfile && pnpm test && pnpm typecheck`
- **Deploy command**: `cd cloudflare && pnpm exec wrangler deploy`
- **Build variables**: `NODE_VERSION=22` (`22.13.0` 이상 권장, `22.12.0`에서도 `vitest.config.ts`가 `--experimental-sqlite`를 자동 적용)
- **Build watch paths (Include)**: `src/*`, `public/*`, `index.html`, `package.json`, `pnpm-lock.yaml`, `vite.config.ts`, `tsconfig*`, `cloudflare/*` (**Exclude**: `*.md`)
