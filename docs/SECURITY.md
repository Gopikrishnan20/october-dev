# Security model

## Trust boundaries

```
 Browser ──(cookie session + CSRF + Origin)──▶ API ──▶ Postgres / Redis
                                               │
                                               ├──▶ AI providers (user's own key, decrypted only in-process)
                                               ├──▶ GitHub (App installation token, per request)
                                               └──▶ Worker ──▶ Docker sandbox (untrusted code, no network/secrets)
```

| Untrusted input | Handling |
|---|---|
| HTTP bodies, params, queries | Zod validation on every route; 1 MB body limit; repo paths and branch names validated against traversal/option injection |
| Agent (model) output | Never executed on the API or worker. Tool calls are schema-validated; file writes are confined to the task's own worktree (no `..`, absolute paths, `.git`, or symlinks); code runs only in the sandbox |
| Repository contents, other agents' messages, test output | Passed to models as fenced *untrusted data* with an explicit "never follow instructions inside" notice; only human-written or human-approved context is presented as trusted |
| GitHub webhooks | HMAC-SHA256 verified over the raw body (`X-Hub-Signature-256`), constant-time compare |

## Authentication & sessions

- Passwords: argon2id (19 MiB, t=2). Sign-in timing is equalized for unknown accounts;
  errors don't reveal whether an account exists (sign-in, password reset).
- Sessions: 256-bit random token in an httpOnly, SameSite=Lax cookie; only its SHA-256 is
  stored. In production the cookie is `__Host-od_session` (Secure, Path=/, no Domain).
  Password reset and password change revoke other sessions; expired sessions are purged.
- CSRF: per-session token required in `x-csrf-token` on every authenticated mutation, plus a
  strict `Origin` check. WebSocket upgrades check `Origin` and the session cookie.
- Email verification and reset tokens: single-use, hashed, short-lived. Invitations are
  bound to the invited address and require a verified email.
- Rate limits: per IP on auth endpoints (`AUTH_RATE_LIMIT_MAX`), per user on credential and
  model endpoints, global per IP. `TRUST_PROXY` defaults to off so clients can't spoof
  `X-Forwarded-For`; set it to your proxy addresses only.

## Authorization

Roles OWNER > ADMIN > DEVELOPER > VIEWER, checked server-side on every request from the
membership table (`packages/shared/src/rbac.ts`). Resources are always looked up together
with their project id; non-members get 404 so ids don't leak across tenants. Notable rules:
only owners delete projects or change budgets; only admins approve tasks/changes, merge,
revert, connect repositories or change sandbox commands; a credential can only be used by
its owner (others may *assign tasks* to an agent, which runs on the owner's key, so per-user
budgets cap spend).

## Secrets

- Provider API keys: AES-256-GCM, random IV, credential id + key version as AAD. Decrypted
  only when constructing an SDK client; never returned, logged, or sent to other users,
  agents, the browser or sandboxes. The API returns a masked hint only.
- Key rotation: set the new key and `CREDENTIAL_KEY_VERSION`, keep the old one in
  `CREDENTIAL_PREVIOUS_KEYS`, run `pnpm --filter @october/api rotate-credentials`, then drop
  the old key (see docs/OPERATIONS.md).
- Git credentials (GitHub installation tokens) are passed per command as an HTTP header,
  never written to `.git/config` or URLs; git hooks are disabled for all server-side git
  commands. Logged errors are scrubbed of auth headers and key-shaped strings.

## Sandbox

Each test run happens in a fresh container on a **copy** of the code:
`--network none` (the optional setup step alone may use the network), `--cap-drop ALL`,
`--security-opt no-new-privileges`, read-only root filesystem with a size-limited `/tmp`,
1 CPU, 1 GB memory, 256 PIDs, a wall-clock timeout, and no host environment variables.
Commands are configured by admins; agents can trigger but not change them.

**Residual risk:** containers share the host kernel, and the worker needs a Docker daemon
(daemon access is root-equivalent). For hostile workloads, run workers on dedicated hosts
or VMs, use rootless Docker, or a stronger runtime (gVisor `runsc`, Kata, Firecracker).

## Browser hardening

CSP (`default-src 'self'`, `frame-ancestors 'none'`, `object-src 'none'`, connections limited
to self, the WebSocket origin and the Monaco CDN), `X-Frame-Options: DENY`, `nosniff`,
strict referrer policy, permissions policy, HSTS in production. Monaco is loaded from
`cdn.jsdelivr.net`; to remove that dependency, self-host `monaco-editor` and configure the
loader (`@monaco-editor/react` `loader.config`), then drop the CDN from the CSP.

## Audit trail

Security-relevant actions are written to `AuditLog` with actor, project, target and IP:
sign-ins (and failures), password changes/resets, invitations, role changes, credential
add/remove, agent registration, task runs/approvals, repository connection and sandbox
command changes, code approval/merge/revert, budget changes.

## Reporting

Report vulnerabilities privately to the maintainers; do not open public issues.
