# KOReaderPyLink

A small Node.js implementation of a KOReader sync server (inspired by `koreader-sync`), with Docker support.

It provides the standard KOReader progress sync endpoints and a small clippings API used by CrossPoint/experiments.

## Features

- KOReader progress sync (register/auth/update/get progress)
- Simple JSON-file storage (`db.json` for users/progress, separate clippings DB)
- Health endpoints for monitoring
- Docker / Docker Compose support

## API Endpoints

### KOReader sync
- `POST /users/create` – create a user (`{ "username": "...", "password": "..." }`)
- `GET /users/auth` – authenticate (headers: `x-auth-user`, `x-auth-key`)
- `PUT /syncs/progress` – update progress (auth required)
- `GET /syncs/progress/:document` – get progress for a document (auth required)

### Health
- `GET /healthstatus` – returns `{ "message": "healthy" }`
- `GET /healthcheck` – returns `{ "state": "OK" }`

### Clippings (extra)
- `GET /api/v1/clippings`
- `GET /api/v1/clippings/:document`
- `PUT /api/v1/clippings/:document`

## Environment Variables

- `PORT` (default: `8081`)
- `DATABASE_PATH` (default: `./data/db.json`)
- `CLIPPINGS_DB_PATH` (default: `clipping.db` next to `DATABASE_PATH`, e.g. `/db/clipping.db`)
- `OPEN_REGISTRATIONS` (`True`/`False`, default: `True`) – allow/disallow new user registration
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

## KOReader setup

In KOReader:

1. Go to **Progress sync**
2. Set **Custom sync server** to `http://<your-server-ip>:8081`
3. Register/login with your username and password

**Note:** KOReader sends the password as an MD5 hash in the `x-auth-key` header; this server stores and compares the value it receives.
