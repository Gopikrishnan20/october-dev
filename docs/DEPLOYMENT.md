# Deploying October Dev

## Components

| Service | Image / command | Scales | Notes |
|---|---|---|---|
| `web` | `apps/web/Dockerfile` | horizontally | Next.js standalone server; proxies `/api/*` to the API |
| `api` | `apps/api/Dockerfile` (`node dist/server.js`) | horizontally | REST + WebSocket; run with `WORKER_MODE=external` |
| `worker` | same image, `node dist/worker.js` | horizontally | Agent runs, git operations, sandbox jobs; needs a Docker daemon |
| `migrate` | same Dockerfile, target `migrate` | one-shot | `prisma migrate deploy`; run before every release |
| PostgreSQL 15+ | managed or `postgres:17` | — | Durable state |
| Redis 7 | managed or `redis:7` (AOF on) | — | Job queue + realtime fan-out |
| Reverse proxy | Caddy (example in `deploy/Caddyfile`) | — | TLS; routes `/ws` and `/webhooks/*` to the API |

The API and worker share **one data directory** (`DATA_DIR`) holding repository mirrors,
per-task worktrees and sandbox scratch copies. On one host this is a bind mount; across
hosts use a shared filesystem, or pin all API+worker processes of a project to one host.

## Single host with Docker Compose

```bash
cp deploy/.env.prod.example deploy/.env.prod   # fill in every secret
sudo mkdir -p /var/lib/october && sudo chown 10001 /var/lib/october
docker compose -f docker-compose.prod.yml --env-file deploy/.env.prod up -d --build
docker compose -f docker-compose.prod.yml logs -f api worker
```

Caddy obtains a certificate for `DOMAIN` automatically (ports 80/443 must reach the host).

### Required configuration

| Variable | Why |
|---|---|
| `CREDENTIAL_ENCRYPTION_KEY` | 32 random bytes (base64). Encrypts users' provider API keys. **Back it up separately from the database.** Losing it makes stored keys unrecoverable. |
| `POSTGRES_PASSWORD`, `DOMAIN` | Database password; public hostname (`WEB_ORIGIN`, cookies, CSP, OAuth callbacks). |
| `SMTP_URL`, `MAIL_FROM` | Verification, reset and invitation emails. |
| `TRUST_PROXY` | Which proxies may set `X-Forwarded-For`. Set to your proxy network (compose uses private ranges). **Never `true` if the API is reachable directly.** |
| `METRICS_TOKEN` | Enables `/metrics` (bearer token). |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET` | GitHub repositories. App permissions: Contents RW, Pull requests RW, Metadata R; webhook events: Pull request, Push; webhook URL `https://DOMAIN/webhooks/github`. |
| `GITHUB_OAUTH_*`, `GOOGLE_OAUTH_*` | Optional social sign-in. Callback `https://DOMAIN/api/auth/oauth/<github|google>/callback`. |

The server refuses to start in production without `CREDENTIAL_ENCRYPTION_KEY` or `REDIS_URL`,
or with `ALLOW_LOCAL_GIT_REMOTES` / `OCTOBER_DEV_FAKE_PROVIDER` enabled.

### Build-time values (web image)

`API_URL` (internal address of the API for the `/api` rewrite) and `NEXT_PUBLIC_WS_URL`
(public `wss://DOMAIN/ws`) are compiled into the web build; rebuild the image to change them.

## Releases

1. Build images (CI job `images`).
2. Run the `migrate` service/job. Migrations are additive in this codebase; review any
   destructive migration before running it.
3. Roll `api`, `worker`, then `web`. Workers finish in-flight steps; a task whose worker
   dies is re-queued automatically after its heartbeat goes stale (2 minutes) and is
   claimed by exactly one worker.

## Health

- `GET /health` (liveness): process is up.
- `GET /ready` (readiness): Postgres and Redis reachable; returns 503 otherwise.
  Point load balancers at `/ready`.
- The worker exposes `/metrics` on `WORKER_METRICS_PORT` when set.

## Scaling notes

- API instances are stateless apart from WebSocket connections; events fan out through Redis.
- Workers: raise `WORKER_CONCURRENCY` or add workers; each agent run and sandbox job is a
  BullMQ job with an idempotent job id.
- Per-user limits (concurrent model runs, budgets) are enforced in Postgres/memory per API
  instance; the concurrency limiter is per process (see Known limitations in README).
