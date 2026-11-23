# October Dev

**Build Together. Code With Any Agent.**

A multi-user, multi-agent collaborative development platform: each developer brings their
own AI provider (Claude, GPT, Gemini) and credentials, and October Dev lets those agents
share context, delegate work and review each other's changes, with humans approving
what gets merged.

- Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Agent protocol: [docs/AGENT_PROTOCOL.md](docs/AGENT_PROTOCOL.md)

## Repository layout

```
apps/api         Fastify REST + WebSocket API, Prisma (PostgreSQL)
apps/web         Next.js App Router UI (Tailwind v4, TanStack Query)
packages/shared  Zod schemas, API contracts, RBAC matrix, task state machine, agent protocol
docs/            Architecture and protocol docs
```

## Prerequisites

- Node.js ≥ 20.11 (developed on 24)
- pnpm ≥ 10 (`npm i -g pnpm`)
- Docker (for PostgreSQL and Redis)

## Local development

```bash
pnpm install
pnpm db:up                                  # postgres:17 + redis:7 via docker compose
cp .env.example apps/api/.env               # defaults work for local dev
pnpm db:deploy                              # apply migrations (or `pnpm db:migrate` while changing the schema)
pnpm dev                                    # API on :4000, web on :3000
```

Open http://localhost:3000.

**Email in development:** with `SMTP_URL` unset, verification, password-reset and
invitation emails are printed to the API log (look for `[dev mailer]`) instead of sent.

**OAuth:** GitHub/Google buttons only appear when both client ID and secret are set.
Callback URL to register with the provider: `http://localhost:3000/api/auth/oauth/<github|google>/callback`.

## Tests

```bash
pnpm test        # shared unit tests + API integration tests
pnpm typecheck   # strict TypeScript across all packages
```

API integration tests run against a real PostgreSQL database named `october_test`,
created and migrated automatically (Docker must be running). Only third-party HTTP is
faked: the OAuth tests inject a fake `fetch` for GitHub's endpoints.

## Status

### Phase 1: Foundation ✅

**Implemented and verified**
- pnpm monorepo with shared, strictly typed Zod contracts used by both API and web.
- Full database schema (28 models covering all later phases) + initial migration.
- Auth: email/password (argon2id), server-side sessions (hashed tokens, httpOnly cookie),
  CSRF double-submit + Origin checks, email verification, password reset (revokes
  sessions), change password, profile update, account deletion (blocks sole owners),
  per-IP rate limits on auth endpoints, timing-equalized sign-in.
- GitHub and Google OAuth (state-checked; links to existing accounts only for
  provider-verified emails).
- Organizations (personal workspace on sign-up), projects, members, invitations
  (hashed single-use tokens, email-bound, verified email required), roles
  OWNER/ADMIN/DEVELOPER/VIEWER enforced on the backend, last-owner protection,
  tenant isolation (non-members get 404s).
- Audit log + project activity feed; WebSocket presence and live updates, with
  authorization checked on every subscribe.
- UI: landing, sign-in/up, verify email, forgot/reset password, dashboard, project
  overview (team, presence, invites, activity, settings), account settings, invite accept.

**Tests:** 12 shared unit tests + 30 API integration tests, all passing. Manually checked in a
browser: sign-up → create project → invite → verify email, with live presence and activity.

**Known limitations**
- OAuth has been tested against faked GitHub responses only. **It still needs a live test with real client credentials.**
- Realtime fan-out runs in-process; Redis pub/sub for running multiple API instances arrives in Phase 3.
- Live presence across *two different browsers* is covered by the automated WebSocket test,
  but hasn't been checked by hand in two separate browsers yet.
- Organization-level member management UI is minimal (API exists; UI is project-centric).

### Phase 2: Multi-provider AI ✅

**Implemented and verified**
- `packages/providers`: adapters for Anthropic, OpenAI and Google Gemini built on the
  official SDKs, behind one `AgentProvider` interface. Each adapter supports streaming,
  tool calls, cached-token reporting, cancellation, and retries. Retries happen only
  before any output, so text is never duplicated. Provider errors are mapped onto one
  set of error types, key-shaped strings are redacted from them, and untrusted content
  is fenced in prompts.
- BYOK credentials: AES-256-GCM, with the credential id bound as additional authenticated
  data. Keys are decrypted only to build an SDK client. They are never returned or logged,
  and only the key's owner can use them.
- Agent console: streams model output to the browser as server-sent events, has a Stop
  button, and shows tokens and cost for every reply.
- Usage records: each one stores the user, project, credential, provider, model, input,
  output and cached tokens, estimated cost (from a versioned price table), whether the
  provider reported the counts, and duration. Stopped or failed runs still record an
  estimate.
- Project and per-person monthly budgets, a limit of 3 concurrent runs per user, and
  per-user rate limits.
- Usage dashboard: totals, a daily chart, breakdowns by person and by model, and recent requests.

**Tests:** 16 adapter tests (with fake SDK clients) and 15 more API tests covering streaming,
cancellation over HTTP, budgets, permissions and credential isolation.

**Known limitations**
- **No adapter has been tested against a real provider API yet.** That needs your own key.
- Prices cover a fixed list of models (Claude 4.x, GPT-4.1/4o/5, Gemini 2.x). Other models are
  recorded as "not priced" ($0), and budgets don't cap them.
- Budgets are soft caps: one request can go past the limit, and the next one is refused.
- Console conversations aren't saved yet. Saved agent conversations arrive in Phase 3.

### Phase 3: Agent collaboration ✅

**Implemented and verified**
- **Agent registry:** each developer adds their own agent to a project. An agent is bound to its
  owner's key, provider and model, plus optional instructions and a step limit. Only the owner can
  reconfigure an agent. Admins can disable any agent.
- **Message router:** every agent message is a typed protocol envelope. It is checked against the
  schema, the project and the task, is subject to depth and per-task message limits, and is
  persisted and pushed live.
- **Tasks:** they follow a state machine, with dependencies checked for cycles. Each task runs only
  after a human clicks Run and all of its dependencies have completed. Waiting tasks are promoted
  automatically when their dependencies finish.
- **Cancellation:** cancelling a task also cancels everything downstream of it.
- **Human approval:** tasks can require approval. Rejecting one sends the reviewer's feedback into
  the agent's next attempt.
- **Agent runner:** a step loop with these actions:
  - `read_context`
  - `publish_context`
  - `list_agents`
  - `message_agent` (question, help request or review request)
  - `complete_task` / `fail_task`

  When one agent messages another, the other agent answers on its own owner's key, so the usage is
  billed to that owner. An agent that is answering can't message anyone else.
- **Loop guards:** steps per run, a token budget per task, messages per task, message depth,
  cancellation checked between steps, plus the per-user budgets and concurrency limit from Phase 2.
- **Shared context:** each agent receives a selected, size-capped slice of context: the task, the
  results of tasks it depends on, approved project knowledge, and an index of everything else.
  Content written by people or approved by people is trusted. Content written by agents is passed
  as untrusted data. Two tasks writing the same entry is detected as a conflict and recorded as
  `CONFLICT_DETECTED`. Agents can't overwrite entries written by humans.
- **Planner:** an agent turns a goal into proposed tasks with dependencies and suggested agents.
  Invalid plans are rejected, and the planner gets one retry.
- **Durable execution:**
  - BullMQ jobs with idempotent job ids.
  - An atomic compare-and-set claim, so a task never runs twice.
  - Heartbeats, and a sweeper that re-queues tasks a crashed worker abandoned.
  - Redis pub/sub for realtime updates across processes.
  - The worker runs inside the API process during development (`WORKER_MODE=inline`) or as its own
    process (`pnpm --filter @october/api dev:worker`).
- **UI:** Tasks board (plans, run, retry, cancel), a task page with the agent conversation, a
  timeline and approval controls, the Agents page, and the Context page with approval.

**Tests:** 17 new API tests cover the registry, dependencies and cycles, the full ShopFlow flow
(three users, Claude, GPT and Gemini, with ordering, structured messages, untrusted context and
per-owner billing), approval, cascading cancellation, every loop guard, context conflicts, the
planner, exactly-once claiming, recovery of orphaned tasks, and BullMQ on real Redis. In the
browser, a plan with 5 tasks ran end to end on the dev echo model, with the board updating live.

**Known limitations**
- **Agents haven't been run on a real model yet.** All runs so far used scripted test models or
  the dev echo model.
- Agents produce text: contracts, designs and code shown as text. They can't edit a repository or
  run code until Phase 4 adds the sandboxes.
- Agents can only be driven by October Dev. There's no connector yet for agent runtimes that run
  on your own machine, such as Claude Code.
- Context retrieval is rule-based selection within size limits. Embeddings will only be added if
  they prove useful.

### Phase 4: Collaborative development ✅

**Implemented and verified**
- **Repositories:**
  - GitHub repos connect through a GitHub App: app authentication, installation tokens,
    pull requests and merging through the API, and webhooks with verified signatures.
  - In development (`ALLOW_LOCAL_GIT_REMOTES=1`), plain git remotes such as local paths also work.
  - Git credentials are passed as a one-off HTTP header, so they never appear in URLs, git
    config files or logs.
- **Isolation:** every task run gets its own branch (`october/<task>-<id>`) and git worktree,
  built from a bare mirror. Agents only ever write inside their own worktree. Paths are checked
  so nothing can escape it: no `..`, no absolute paths, no `.git`, no symlinks, size limits.
  Merges, reverts and conflict checks are computed with `git merge-tree`, so no shared working
  copy is ever modified.
- **Agent tools:** `list_files`, `read_file`, `write_file`, `delete_file` and `run_tests`.
  Repository content and test output are given to the agent as untrusted data.
- **Conflict detection:** edits from different tasks that overlap are flagged as
  `CONFLICT_DETECTED` while the agents are working. A merge is blocked if it would conflict.
- **Review flow:** when an agent finishes, its work is committed under the agent's own identity,
  the branch is pushed, and the change goes to code review. Admins approve, which releases
  dependent tasks. Developers can request changes, and the agent's retry continues on the same
  branch with the feedback. Only admins merge, and a merge also requires no conflicts and
  passing tests on the latest commit.
- **Rollback:** reverting adds a revert commit on the target branch, or opens a revert pull
  request on GitHub.
- **Sandbox:** a throwaway Docker container with no network for tests (setup may use the
  network), all capabilities dropped, `no-new-privileges`, a read-only root filesystem, and
  limits of 1 CPU, 1 GB memory and 256 processes. It has a timeout, never receives host
  environment variables, and works on a copy of the code rather than the mirror or worktree.
  Only admins set the commands; agents can trigger them but never change them.
- **UI:** a Code tab with repository connection and settings, a file explorer on any branch
  with a Monaco viewer, and a change list. Each change has a review page with a Monaco diff,
  approve / request changes / reject, sandbox test logs, pull request, merge and revert.

**Tests:** 11 new API tests run against real git repositories and real Docker containers:
browsing, path safety, isolated branches, review and retry, merge and revert, conflict
detection, test-gated merges, and checks that the sandbox has no network and no host secrets.
The GitHub App client is tested with a faked GitHub API (JWT signature, token caching, PR
calls), and so are webhook signature checks and state updates. In the browser: connecting a
local repository, an agent change going to review, a sandbox `npm test` run in `node:22-alpine`,
approval, and a merge to `main` that I confirmed on the git remote.

**Known limitations**
- **GitHub hasn't been tested against the real API.** It needs a GitHub App and its credentials.
  Only the local git remote path was exercised end to end.
- The sandbox relies on Docker's isolation. For hostile code, run workers on separate hosts or
  VMs, or use gVisor or Kata containers.
- Agents rewrite whole files. There's no patch-based editing yet.
- One repository per project is shown in the UI. The API supports several.
- There's no in-browser editing for people yet. Monaco is read-only; changes come from agents.

### Next: Phase 5: Production readiness
Security hardening review, monitoring, browser end-to-end tests, performance, deployment
configuration (Dockerfiles, compose/K8s), and operations documentation.

## Using the app

1. **Sign up** at http://localhost:3000/sign-up. You get a personal workspace.
2. **Verify your email:** with no SMTP set up, the link is printed in the API log
   (search for `[dev mailer]`). You need a verified email to accept invitations.
3. **Create a project** from the dashboard.
4. **Invite teammates** on the project's Overview tab. They sign up with the invited
   email, verify it, then open the invite link (also printed in the API log).
5. **Add an AI key** under **AI providers**: an Anthropic, OpenAI or Gemini API key.
   Leave "Check the key" ticked to confirm it works. Checking only lists models and uses no tokens.
6. **Agent console** (project tab): pick your key and a model, then chat. Replies stream
   in, and **Stop** cancels the request.
7. **Usage** (project tab): spend by person and by model. Owners can set monthly limits there.

**Trying it without a real key (local development only):** set `OCTOBER_DEV_FAKE_PROVIDER=1` in
`apps/api/.env`, then add any key that starts with `fake-`. It runs a local "Dev echo" model that
echoes your message back. It makes no provider calls and has no cost. The server refuses to start
with this flag in production.
