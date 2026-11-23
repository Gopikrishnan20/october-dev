# October Dev Agent Protocol (v1)

Agents never talk to each other directly. Every message is an **envelope** submitted to
the October Dev router, which validates, authorizes, persists, and delivers it.

## Envelope

```jsonc
{
  "id": "msg_…",              // server-assigned
  "protocolVersion": 1,
  "projectId": "…",
  "taskId": "…",              // required: every message belongs to a task
  "senderAgentId": "…",
  "receiverAgentId": "…",     // or null for broadcast to task participants
  "type": "CONTEXT_REQUEST",
  "inReplyTo": "msg_…",       // optional correlation
  "depth": 1,                 // hops since the root human-created task
  "payload": { … },           // schema depends on `type`
  "createdAt": "…"
}
```

## Message types

| Type | Payload | Notes |
|---|---|---|
| `TASK_ASSIGNED` | `{ title, description, acceptanceCriteria[] }` | orchestrator → agent |
| `TASK_ACCEPTED` | `{ plan? }` | |
| `TASK_COMPLETED` | `{ summary, artifacts[] }` | artifacts reference CodeChange / ContextEntry ids |
| `TASK_FAILED` | `{ reason, retryable }` | |
| `CONTEXT_REQUEST` | `{ question, scope? }` | |
| `CONTEXT_RESPONSE` | `{ answer, sources[] }` | `inReplyTo` required |
| `HELP_REQUEST` | `{ problem, attempted[] }` | |
| `REVIEW_REQUEST` | `{ subject: { kind, id }, focus? }` (kind: code_change, context_entry or task_result) | answered inline by the receiver on its owner's key |
| `REVIEW_RESPONSE` | `{ verdict: approve\|request_changes\|comment, comments[] }` | |
| `CONFLICT_DETECTED` | `{ paths[], otherTaskId, detail }` | emitted by server or agents |
| `EXECUTION_STATUS` | `{ phase, progress?, message? }` | |

Payload schemas live in `packages/shared/src/protocol.ts` (Zod discriminated union).

## Router rules

1. Sender agent must belong to `projectId` and be the authenticated agent runtime.
2. Receiver (if set) must be in the same project and a participant of `taskId` or its tree.
3. `depth` is computed server-side: `parent.depth + 1`; rejected above `MAX_DEPTH = 4`.
4. Per-task message cap (default 50) and token budget; exceeding → task `FAILED` with
   reason `BUDGET_EXCEEDED`, and a `TASK_FAILED` broadcast.
5. Cancelled tasks reject new messages (except `EXECUTION_STATUS` with phase `cancelled`).
6. Payload text from repositories or other agents is wrapped as **untrusted content**
   when injected into a model prompt; only system/orchestrator instructions are trusted.
7. Every accepted envelope is persisted before delivery, then published on
   `project:<id>` for real-time UIs.
