# Teammate context reset

`subagent_context_reset` drops one teammate's conversation from the **model
history** in DeepSeek Harness, while the append-only session log — and therefore
the Web UI transcript — keeps every earlier message.

Nothing is deleted and no new event type is written. The tool appends one
`user/message` carrying the stock surface replacement the compaction seam already
uses (`surfaceOp: { op: 'replace', startSeq, endSeq }`), which shadows the current
model-visible history, then appends the replacement brief. A session is
event-sourced into two projections: the *surface* the model reads, and the
human transcript, which reads append-origin events. The reset rewrites only the
first one.

## What it does

- **One tool, no UI and no client module.** The bundle registers
  `subagent_context_reset` and one Host row; there is no command, no Client half,
  no projection, and no system-prompt text.
- **Lead-only, own tree only.** The tool is registered for the tree root — the
  agent whose `ctx.subagents.rootOf(caller)` is the caller itself — and a target
  must report that same tree root. A teammate cannot reset itself, a sibling, or an
  agent above it; the root cannot reset its own Session through this tool.
- **The system prompt is untouched.** The surface head holds the rendered system
  prompt: the Session surface fold refuses any non-`system/message` replacement
  covering node 0, and the loop re-renders that prompt on every request. The reset
  therefore rewrites nodes from index 1 to the end, exactly like a compaction
  range.
- **The replacement brief is a normal context message.** It carries this plugin's
  own message source kind with `form: 'instructions'`, so the stock Chat renderer
  shows it as a collapsed context row without any Client module. It names the
  teammate, the project directory, the Session id, and states that earlier work is
  gone and that it must wait.
- **Workspace instructions come back by themselves.** `dsh-agent-instructions`
  re-detects a missing baseline on the next `agent/pre-step` and re-injects
  `AGENTS.md`; pushing a copy here would duplicate it, because that plugin
  deduplicates on content plus source.
- **Durable through the log.** A later cold resume replays the replacement exactly
  as it was folded live: the shadowed events stay in the log and stay out of the
  model history.

## Usage

```
subagent_context_reset({
  agent: "reviewer",        // name from list_agents
  brief: "You review the DSH plugin bundle in this workspace. Report findings only.",
})
```

`brief` is optional but recommended: it is the first content of the new context.
The tool returns a compact record:

```json
{
  "agent": "reviewer",
  "sessionId": "session-…",
  "mode": "awakened",
  "applied": true,
  "shadowedEvents": 7,
  "wakeSent": true
}
```

`mode` is `idle` when a resident idle teammate was reset in place, and `awakened`
when a disposed teammate was woken for the write. `shadowedEvents` counts the
previous model-visible events that are now hidden; `0` means only the system head
existed.

## Timing and lifecycle

- **Running** → refused. Replacing the surface mid-turn would shadow the tool call
  whose result the step still has to append, leaving an orphan result in the next
  request.
- **Resident and idle** → `agent.runMaintenance()` claims the idle phase, so no
  waking input can race the replacement, and the write happens there.
- **Disposed** (the normal state of a teammate between turns) → the Session is
  append-closed, so the tool sends a short wake message through
  `ctx.subagents.sendMessage()`. That cold-resumes the child, and the reset is
  applied from an `agent/created` listener: it runs after the Session is entered
  and announced and before the loop releases the queued wake message. The wake
  turn costs one extra model request; because the sender is the child's direct
  parent, its closing text is not reported back to the lead.

## What the teammate sees after the reset

1. `system` — the re-rendered prompt (preset, persona, role, tools).
2. The short reset notice (the replacement node itself).
3. The lead's brief with the teammate's identity and project directory.
4. The wake message ("wait for instructions") when the target had to be revived.
5. The `AGENTS.md` baseline and runtime context re-injected by the harness on the
   next pre-step.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `wakeText` | *"Context was reset by the lead. Do not start, repeat, or resume any work. Wait for the lead's next instruction and answer nothing else."* | The message that revives a disposed teammate so the reset has a writable Session. |

## Edge cases

- **Bare Session ids.** `subagents.resolveName()` returns any single token as a
  Session id when no name matches. A live target is therefore authorized by the
  tree-root comparison; a disposed target is authorized by the subagent manager
  during the cold resume, which refuses a non-member before any Session is written.
- **A surface with only the head** (a fresh Session with just the system prompt)
  has nothing to shadow: the tool only appends the brief and reports
  `shadowedEvents: 0`.
- **A parked inbox** is not discarded: pending next-step or next-turn input still
  runs after the reset, against the fresh context.
- **A wake that finds the target already resident** (a race between discovery and
  delivery) falls back to resetting it in place; a wake that fails leaves no pending
  reset behind.
- **A failed reset inside the creation listener** is contained: listener failures
  cannot fail the teammate's creation, so the failure is logged and surfaced to
  the caller as a tool error.
- **External subagents** (ACP, SDK, Claude Code, Codex) have no in-process Session
  this plugin can write; the manager's refusal is reported as a tool error.
- **Ordering with `dsh-mcp-toggle`.** A cold-resumed teammate may receive the full
  MCP tool set for its first request in the current profile; that is an independent
  issue in the toggle plugin, not a consequence of this reset.

## Install

- **Plugins → Add plugin** and paste this repository URL, or add the marketplace
  index source
  `https://raw.githubusercontent.com/mark99i/dsh-subagent-context-reset/main/market/index.json`
  in the Discover tab (requires the plugin-market bundle).
- For local development the composed profile can link the checkout instead
  (`link:/path/to/this/directory`). Its imports resolve from the DSH installation;
  `node_modules/@deepseek-ai/*` symlinks cover a linked local directory, and the
  test loader shim covers a bare clone.

## Tests

`npm test` runs the unit suite (`node --test`) with `test/loader.mjs`, a test-only
module-resolution shim that maps `@deepseek-ai/*` to the DSH installation. The suite
covers the registration gate, the idle and awakened paths, the refusal cases
(running, outside the tree, self, descendant), the wake-failure and
listener-failure containment, the brief content, and a real
`@deepseek-ai/dsh-session` surface fold proving the replacement is accepted, the
log keeps the shadowed events, and the system head is protected. No network, no
running Host.

## Verification status

Live checks on DSH 0.2.2-rc.5: a teammate was asked to read a file containing a
unique token and report it; `subagent_context_reset` then woke the disposed
teammate and reset it. Its session log kept the earlier rows (tool call, result,
assistant answer quoting the token), gained one replacement `user/message` with
`surfaceOp { op: 'replace', startSeq: 10, endSeq: 24 }` plus the brief, and
re-loaded `AGENTS.md` after the reset. Asked about the token afterwards, the
teammate answered `NONE`: the token was absent from the derived model messages but
still present in the append-only log.

## Limitations

- Local in-process teammates only.
- The reset changes the model-visible message surface only: the system prompt,
  durable `request/header` history, and the session title are untouched.
- The replacement node itself is not rendered by the stock Chat definitions (they
  match append-origin events only); the visible new content is the appended brief.
- The tool needs `ctx.agents`, `ctx.subagents`, and `ctx.workingDirectory`, so
  `engines.dsh` is bounded to the `0.2.x` line it was tested against.
