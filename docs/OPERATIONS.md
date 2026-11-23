# Operations runbook

## Monitoring

**Prometheus** (`GET /metrics` with `Authorization: Bearer $METRICS_TOKEN`; worker on
`WORKER_METRICS_PORT`):

| Metric | Use |
|---|---|
| `october_http_request_duration_seconds{method,route,status}` | Latency and error rate per route template |
| `october_unhandled_errors_total{source}` | Any value > 0 deserves a look (`http`, `agent_run`, `unhandled_rejection`) |
| `october_agent_task_runs_total{outcome}` | Completed / failed / stopped agent runs |
| `october_model_tokens_total{provider,direction}`, `october_model_calls_total` | Model usage; `reported="false"` means estimated |
| `october_sandbox_jobs_total{status}` | Sandbox health (watch `TIMED_OUT`, `FAILED` with exit `null` = Docker problem) |
| `october_process_*`, `october_nodejs_*` | Memory, event-loop lag, GC |

Suggested alerts: readiness failing > 2 min; 5xx rate > 1% for 5 min; p95 latency > 2 s on
non-streaming routes; any `october_unhandled_errors_total` increase; sandbox jobs failing
with no exit code; Postgres disk > 80%.

**Logs** are JSON (pino). Every response carries `x-request-id`; search logs by `reqId`.
Cookies, authorization headers, CSRF tokens, passwords and API keys are redacted.

## Routine maintenance (automatic)

Every 10 minutes each worker purges expired sessions and old tokens, expires lapsed
invitations, removes worktrees no longer needed (merged/rejected/rolled back, cancelled,
or finished without code; failed tasks keep theirs for retries), and deletes sandbox scratch
copies older than 2 hours. Every minute it re-queues tasks whose worker stopped heartbeating.

## Backups and recovery

- **Postgres:** `deploy/backup.sh /backups` nightly (custom-format `pg_dump`, 14-day
  retention). For point-in-time recovery use your provider's WAL archiving.
- **`DATA_DIR`:** included in the backup script. Mirrors can be re-fetched; agent branches
  are pushed to the remote when a task finishes, so the main loss on data-dir failure is
  uncommitted work of running tasks (re-run them).
- **`CREDENTIAL_ENCRYPTION_KEY`:** store in your secret manager, separately from DB backups.
- **Redis:** AOF enabled. Losing Redis loses queued (not yet started) jobs only; re-run the
  affected tasks (they remain ASSIGNED/WAITING in Postgres; `recoverStale` handles RUNNING ones).

Restore drill (do this quarterly):

```bash
docker compose -f docker-compose.prod.yml stop api worker web
docker compose -f docker-compose.prod.yml exec -T postgres \
  pg_restore -U october -d october --clean --if-exists < /backups/october-YYYYMMDDTHHMMSSZ.dump
tar -C /var/lib -xzf /backups/october-data-YYYYMMDDTHHMMSSZ.tar.gz
docker compose -f docker-compose.prod.yml up -d
curl -fsS https://$DOMAIN/api/ready   # blocked externally by Caddy; check from the host instead
```

## Rotating the credential encryption key

1. Generate a new key; set `CREDENTIAL_ENCRYPTION_KEY=<new>`, `CREDENTIAL_KEY_VERSION=<n+1>`,
   `CREDENTIAL_PREVIOUS_KEYS=<n>:<old>`; deploy. New keys use the new version; old ones
   still decrypt.
2. Re-encrypt existing rows with the new key:
   `docker compose -f docker-compose.prod.yml run --rm api node dist/rotate-credentials.js`
   (from a source checkout: `pnpm --filter @october/api rotate-credentials`). It reports how
   many rows moved and lists any it couldn't decrypt.
3. When it reports 0 failures, remove `CREDENTIAL_PREVIOUS_KEYS` and deploy.

## Incidents

| Symptom | Check |
|---|---|
| Agents stuck in "Queued" | Worker running? Redis reachable? `REDIS_PREFIX` identical on API and worker? |
| Tasks fail with "Provider error (auth)" | The owner's key was revoked; they must update it on the AI providers page |
| "BUDGET_EXCEEDED" | Owner raises limits on the project's Usage page |
| Sandbox jobs fail with no exit code | Worker can't reach Docker; check socket mount / `DOCKER_GID` |
| "Could not reach the provider" on key check | Egress firewall or provider outage |
| Spike in 429 on sign-in | Possible credential stuffing; review `user.sign_in_failed` audit entries by IP |
| Leaked provider key | The user deletes it in the UI (row removed); they must revoke it at the provider too |
