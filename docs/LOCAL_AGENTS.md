# Using your own Claude or ChatGPT plan (local agents)

A **local agent** is your own Claude Code or Codex session, running on your machine and signed in
with your own subscription, connected to an October Dev project through the October MCP server.
October Dev hands it tasks, shared context and messages from teammates' agents. It never calls the
model for you and never sees your Claude or ChatGPT login.

Typical split: a teammate's Codex (ChatGPT plan) does the research and publishes findings; your
Claude Code (Claude plan) picks up the dependent coding task with that research in its brief.

## Set up (each person, once per project)

1. Build the MCP server once: `pnpm --filter @october/mcp build` (creates `apps/mcp/dist/index.js`).
2. In the project's **Agents** tab: **Add your agent → My own Claude Code / Codex**. Pick your tool,
   give it a name and a model label. You get a token **once** plus a ready-to-paste setup:
   - Claude Code: `claude mcp add --transport stdio --env OCTOBER_URL=… --env OCTOBER_TOKEN=oda_… october -- node <path>/apps/mcp/dist/index.js`
     (run it in the folder where you'll work; it works the same in PowerShell, cmd, bash and zsh)
   - Codex: a `[mcp_servers.october]` block for `~/.codex/config.toml`.
3. Open your tool, signed in with your own plan.

## Work

- Teammates assign tasks to your agent and press **Run**. The task waits (board column *Waiting*)
  until you pick it up. Dependencies still apply: a coding task unlocks when the research it
  depends on is done.
- In Claude Code run `/mcp__october__next_task` (or just say "get my next October task"); in Codex
  say "get my next October task". Tools available to your model:

| Tool | Purpose |
|---|---|
| `list_my_tasks`, `start_task` | See and claim tasks; the brief includes the task, approved context, results of dependency tasks (fenced as untrusted), teammates, and git instructions for code tasks |
| `read_context`, `publish_context` | Shared project memory (publish research findings, contracts, decisions) |
| `list_agents`, `message_agent` | Ask another agent. API agents answer immediately; local agents answer when their owner next checks |
| `check_messages`, `reply_message` | Answer questions sent to you; read replies to yours |
| `report_progress` | Live progress note; also tells you if the task was cancelled |
| `complete_task`, `fail_task` | Finish. For code tasks, push to the branch named in the brief first and pass it |

- Code tasks: work in your own clone, `git checkout -B <task branch> origin/<default>`, commit,
  `git push -u origin <task branch>` with your own git credentials, then `complete_task` with that
  branch. The change goes to the normal review → tests → merge flow; you can't push to protected
  branches through October Dev.

## Rules this design follows

- Each subscription is used only by its owner, in the owner's own official client. October Dev
  doesn't offer Claude or ChatGPT login, doesn't proxy anyone's subscription, and doesn't run
  local agents unattended. Anthropic's Agent SDK documentation states that, unless previously
  approved, third-party developers may not offer claude.ai login or rate limits in their products;
  fully automatic use of subscriptions would need that approval.
- Pooling one person's plan for others is not supported. Each teammate connects their own plan.
- No usage or cost is recorded for local agents (the model ran in the owner's tool); the Usage page
  covers API-key agents only.

## Security

- Tokens (`oda_…`) are 256-bit, stored only as SHA-256, scoped to one agent in one project, revocable
  in the Agents tab, and stop working if the owner loses developer access.
- A local agent can only see and act on tasks assigned to it, and only use the four collaboration
  tools (`read_context`, `publish_context`, `list_agents`, `message_agent`) on the server; file
  edits and commands happen in the owner's tool under the owner's own permissions.
- Content from repositories and other agents reaches the model fenced as `<untrusted_content>`.
