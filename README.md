# KOReaderSync

A small Node.js implementation of a KOReader sync server (inspired by `koreader-sync`), with Docker support.

Repo: https://github.com/jsavargas/KOReaderSync

It provides the standard KOReader progress sync endpoints and a small clippings API used by CrossPoint/experiments.

## Features

- KOReader progress sync (register/auth/update/get progress)
- Stores sync progress metadata sent by clients (e.g. `title`, `authors`, `filename`)
- Simple JSON-file storage (`db.json` for users/progress, separate `clipping.db` for clippings, `history.db` for history)
- Clippings API (CrossPoint-compatible) with book metadata association
- Telegram bot webhook (`/start`, `/id`, `/user`, `/password`)
- Optional Telegram notification when a new clipping is received
- Health/debug endpoints
- Docker / Docker Compose support
- Vercel serverless deployment support

## API Endpoints

### KOReader sync
- `POST /users/create` – create a user (`{ "username": "...", "password": "..." }`, requires `tg` header)
- `GET /users/auth` – authenticate (headers: `x-auth-user`, `x-auth-key`, `tg`)
- `PUT /syncs/progress` – update progress (auth required; extra metadata fields are preserved)
- `GET /syncs/progress/:document` – get progress for a document (auth required)

**Auth notes:** sync endpoints require the `tg` header (Telegram user ID). The user is associated to that `tg`; if `tg` is missing or does not match the registered user, sync is rejected.

### Health
- `GET /healthstatus` – returns `{ "message": "healthy" }`
- `GET /healthcheck` – returns `{ "state": "OK" }`

### Clippings
- `GET /api/v1/clippings` – list progress/document records
- `GET /api/v1/clippings/:document` – get clippings for a document (`sync_version: 2`, cursor/limit support)
- `PUT /api/v1/clippings/:document` – upload clippings for a document (sends Telegram notification for new clippings when configured; `tg` header can override the destination chat ID)

### Debug (protected)
- `GET /api/db` – view `db.json` (users + documents/progress)
- `GET /api/clipping` – view clippings DB (`clipping.db`)
- `GET /api/db/clippings` – alias for `/api/clipping`
- `GET /api/history` – view history DB (`history.db`)
- `DELETE /api/db/clippings` – delete all clippings
- `DELETE /api/db/clippings/:document` – delete clippings for a document

Debug endpoints require `ADMIN_KEY` (send as `x-admin-key` header or `?key=`). If `ADMIN_KEY` is not set, they are disabled.

## Environment Variables

- `PORT` (default: `8081`)
- `DATABASE_PATH` (default: `./data/db.json`, or `/tmp/db.json` on Vercel)
- `CLIPPINGS_DB_PATH` (default: `clipping.db` next to `DATABASE_PATH`, e.g. `/db/clipping.db`)
- `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` (optional) – use Upstash Redis REST as storage (recommended for Vercel)
- `KV_REST_API_URL` / `KV_REST_API_TOKEN` (optional) – Vercel KV/Upstash-compatible aliases
- `HISTORY_DB_PATH` (default: `history.db` next to `DATABASE_PATH`, e.g. `/db/history.db`)
- `KOSYNC_DB_KEY` / `KOSYNC_CLIPPINGS_KEY` / `KOSYNC_HISTORY_KEY` (optional) – Redis key names
- `OPEN_REGISTRATIONS` (`True`/`False`, default: `True`) – allow/disallow new user registration
- `TOKENBOT` (optional) – Telegram bot token for clipping notifications
- `userid` (optional) – Telegram chat/user ID for clipping notifications
- `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` (optional) – alternative Telegram env names
- `tg` request header (required for sync) – Telegram chat ID; also used as per-request clipping notification destination (spaces are removed)
- `ADMIN_KEY` (optional) – protects debug endpoints (`x-admin-key` header or `?key=`)
- `RECEIVE_RANDOM_DEVICE_ID` (`True`/`False`) – reserved (not currently used)
- `WEBHOOK_ENABLED` (`True`/`False`) – reserved (not currently used)
- `WEBHOOK_URL` – reserved (not currently used)

## Run with Docker

```sh
docker build -t koreaderpylink .
docker run -d \
  -v $(pwd)/data:/app/data \
  -p 8081:8081 \
  --name koreaderpylink \
  -e OPEN_REGISTRATIONS="True" \
  koreaderpylink
```

## Run with Docker Compose

```sh
docker compose up -d --build
```

## Run locally

```sh
npm install
npm start
```

## Deploy to Vercel

This repo includes `vercel.json` and an `api/` serverless entrypoint.

- Set environment variables in Vercel (e.g. `TOKENBOT`, `userid`, `OPEN_REGISTRATIONS`, `ADMIN_KEY`, Upstash vars)
- For persistent storage use Upstash Redis (`UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`)

## Telegram bot

- Bot: `@clippingsendbot`
- Webhook endpoint: `POST /api/telegram/webhook`
- Commands:
  - `/start` or `/id` → shows your Telegram ID
  - `/user` → shows your current username
  - `/user <name>` → creates/changes your username (only if available, linked to your Telegram ID)
  - `/password <pass>` → sets your password (stored as MD5 hash for KOReader compatibility)

## KOReader setup

In KOReader:

1. Go to **Progress sync**
2. Set **Custom sync server** to `http://<your-server-ip>:8081`
3. Register/login with your username and password

**Note:** KOReader sends the password as an MD5 hash in the `x-auth-key` header; this server stores and compares the value it receives.
