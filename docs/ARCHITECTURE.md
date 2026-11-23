# October Dev — Architecture

> Build Together. Code With Any Agent.

This document is the source of truth for system design. It is written before code and
updated as phases land. Sections marked **(planned)** are designed but not yet built.

## 1. System overview

```
┌──────────────┐  HTTPS (cookie session + CSRF)  ┌──────────────────────────┐
│  apps/web    │ ──────────────────────────────▶ │  apps/api (Fastify)      │
│  Next.js     │ ◀── WebSocket (/ws, authed) ──▶ │  REST + WS gateway       │
└──────────────┘                                 │  RBAC · Zod · audit log  │
                                                 └───────┬───────┬──────────┘
                                                         │       │
                                    Prisma               │       │ BullMQ
                                ┌────────────────────────▼┐  ┌───▼────────────┐
                                │ PostgreSQL              │  │ Redis          │
                                │ durable state, audit,   │  │ queues, pubsub,│
                                │ agent messages, usage   │  │ rate limits    │
                                └─────────────────────────┘  └───┬────────────┘
                                                                 │
                                                  ┌──────────────▼───────────────┐
                                                  │ apps/worker (planned)        │
                                                  │ orchestrator · agent runtime │
                                                  │ provider adapters (BYOK)     │
                                                  └──────────────┬───────────────┘
                                                                 │ Docker API
                                                  ┌──────────────▼───────────────┐
                                                  │ Sandbox containers (planned) │
                                                  │ one per agent run, git       │
                                                  │ worktree mount, no secrets,  │
                                                  │ cpu/mem/time limits, no net  │
                                                  └──────────────────────────────┘
```

**Hard rule:** the API process never executes agent-generated code. Only the worker,
and only inside sandbox containers.

## 2. Repository layout

```
apps/
  api/        Fastify REST + WebSocket gateway, Prisma, auth, RBAC
  web/        Next.js App Router frontend
  worker/     (Phase 3+) BullMQ consumers: orchestrator, agent runtime, sandboxes
packages/
  shared/     Zod schemas, API contracts, roles/permissions, agent protocol types
docs/         Architecture, protocol, security, deployment
docker-compose.yml   Postgres + Redis for local dev
```

Frontend and backend import request/response schemas from `@october/shared`,
so contracts cannot drift silently — a change breaks typecheck on both sides.

## 3. Tenancy & authorization model

- **Organization** is the tenant boundary. Every project belongs to exactly one org.
- **Project membership** grants a role: `OWNER > ADMIN > DEVELOPER > VIEWER`.
- Org members get an org-level role; project role is the max of explicit project
  membership and (for org OWNER/ADMIN) inherited admin access.
- Authorization is enforced in the API by `requireProjectRole(minRole)` /
  `requireOrgRole(minRole)` guards that load membership from the DB on every request.
  Resources are always queried with the tenant key in the `where` clause
  (`{ id, projectId }`) — never by id alone — so a leaked id cannot cross tenants.
- Permissions are expressed as a static matrix in `packages/shared/src/rbac.ts`
  and unit tested.

## 4. Authentication

| Mechanism | Status |
|---|---|
| Email + password (argon2id) | Phase 1 |
| Opaque session tokens, SHA-256 hashed at rest, httpOnly SameSite=Lax cookie | Phase 1 |
| CSRF: double-submit token header `x-csrf-token` on all mutating requests | Phase 1 |
| Email verification (single-use hashed token, 24h) | Phase 1 (dev mailer logs link) |
| Password reset (single-use hashed token, 1h, revokes sessions) | Phase 1 |
| Account deletion (re-auth with password; blocks if sole owner of an org) | Phase 1 |
| GitHub OAuth / Google OAuth | Designed — enabled when client IDs configured (**pending live verification**) |

Sessions are server-side rows so they can be revoked. The cookie carries only a random
256-bit token; the DB stores its hash.

## 5. Multi-provider AI (Phase 2)

`AgentProvider` interface in `packages/shared/src/agents.ts`; adapters in the worker
using the official SDKs (`@anthropic-ai/sdk`, `openai`, `@google/genai`). Capabilities
(tool calling, streaming, context window, cached-token reporting) are declared per model
in `ModelInfo.capabilities` rather than assumed uniform.

**Credentials**: AES-256-GCM with a per-record random 96-bit IV and the record id as
associated data; the data key comes from `CREDENTIAL_ENCRYPTION_KEY` (env / KMS in prod).
Ciphertext is only decrypted inside the worker at call time; the API returns only a
masked hint (`sk-…abcd`). Never logged — the logger has redaction paths for
`apiKey`, `authorization`, `cookie`, `password`, `token`.

**Consumer subscriptions** (Claude Pro/Max, ChatGPT Plus) do **not** provide API credits
and are not used. Integration with Claude Code or other local agent runtimes is via a
"local agent" connector the developer runs on their own machine with their own auth,
which talks to October Dev's protocol over an authenticated WebSocket (Phase 3+).

## 6. Agent collaboration engine (Phase 3)

See [AGENT_PROTOCOL.md](./AGENT_PROTOCOL.md). Summary:

- Agents are registered per project, owned by one user, bound to one credential.
- All agent↔agent traffic is a typed `AgentEnvelope` persisted in `AgentMessage`,
  routed by the server, authorized against project membership and agent tool permissions.
- Loop prevention: `depth` (max 4), per-task message cap (default 50), per-task token
  budget, and cancellation propagated through the task tree.

## 7. Tasks & orchestration (Phase 3)

States: `PENDING → ASSIGNED → RUNNING → (WAITING_DEPENDENCY | WAITING_APPROVAL) →
COMPLETED | FAILED | CANCELLED`. Transitions are validated by a pure state machine in
`packages/shared/src/tasks.ts`. Dependencies form a DAG (cycle-checked on insert).
The orchestrator enqueues every task whose dependencies are all `COMPLETED`;
BullMQ jobs use the task id + attempt as job id for idempotency.

## 8. Code collaboration & sandboxes (Phase 4)

GitHub App auth (installation tokens, never user PATs). Each agent run gets its own
branch `october/<task-slug>-<short-id>` and a dedicated git worktree mounted into a
container (`--network none` by default, `--memory`, `--cpus`, `--pids-limit`,
read-only root fs, timeout). Diffs are computed in the worker and stored as
`CodeChange`. Protected branches require human approval; agents can only open PRs.

## 9. Usage & billing

`UsageRecord` per model call: user, project, agent, provider, model, input/output/cached
tokens, estimated cost (from a versioned price table), provider-reported usage, duration,
task. BYOK is fully implemented in Phase 2; shared project credits are modeled
(`ProjectBudget`) but disabled.

## 10. Real-time

`/ws` WebSocket authenticated by the session cookie during upgrade (plus Origin check).
Clients subscribe to `project:<id>` channels; the server checks membership on each
subscribe. Fan-out across API instances via Redis pub/sub. Presence is tracked per
connection with heartbeats.

## 11. Phase plan

| Phase | Scope | Status |
|---|---|---|
| 1 | Monorepo, Postgres/Redis, auth, orgs, projects, RBAC, invitations, dashboard | done |
| 2 | Provider adapters, encrypted credentials, streaming, usage | done |
| 3 | Agent registry, protocol router, orchestrator, shared context, WS activity | done |
| 4 | GitHub App, repo explorer, Monaco, sandboxes, diffs, PRs | planned |
| 5 | Hardening, monitoring, E2E, deployment | planned |
