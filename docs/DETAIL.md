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

- **One tool, no UI, no client module, no configuration.** The bundle registers
  `subagent_context_reset` and one Host row; there is no command, no Client half,
  no projection, and no system-prompt text.
- **Lead-only, own tree only.** The tool is registered for the tree root — the
  agent whose `ctx.subagents.rootOf(caller)` is the caller itself — and a live
  target must report that same tree root. A teammate cannot reset itself, a
  sibling, or an agent above it; the root cannot reset its own Session through
  this tool.
- **The system prompt is untouched.** The surface head holds the rendered system
  prompt: the Session surface fold refuses any non-`system/message` replacement
  covering node 0, and the loop re-renders that prompt on every request. The reset
  therefore rewrites nodes from index 1 to the end, exactly like a compaction
  range.
- **The replacement brief is a normal context message.** It carries this plugin's
  own message source kind with `form: 'instructions'`, so the stock Chat renderer
  shows it as a collapsed context row without any Client module. It names the
  teammate and states that earlier work is gone and that the lead's next
  instruction follows. The project directory and the Session id are deliberately
  omitted: the harness re-injects the working directory in its runtime-context
  snapshot after the reset, and the Session id is runtime bookkeeping.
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

Send the teammate its instruction right after the call (for example with
`send_message`). The tool returns a compact record:

```json
{
  "agent": "reviewer",
  "sessionId": "session-…",
  "mode": "deferred",
  "applied": false,
  "shadowedEvents": 0
}
```

`mode` is `immediate` when a resident idle teammate was reset in place, and
`deferred` when the teammate was disposed. `shadowedEvents` counts the previous
model-visible events that are now hidden; `0` also means only the system head
existed.

## Timing and lifecycle — no synthetic turn

- **Running** → refused. Replacing the surface mid-turn would shadow the tool call
  whose result the step still has to append, leaving an orphan result in the next
  request.
- **Resident and idle** → `agent.runMaintenance()` claims the idle phase, so no
  waking input can race the replacement, and the write happens there.
- **Disposed** (the normal state of a teammate between turns) → its Session is
  append-closed. The reset is **deferred**, remembered for this Host process, and
  applied from an `agent/created` listener when the teammate is resumed for its
  next real turn: that listener runs after the Session is entered and announced
  and before the resumed Agent's queued input is admitted, so the replacement lands
  strictly before the new instruction.
- **Why not wake it.** Waking a disposed teammate with a `sendMessage` creates a
  real activation. The subagent manager reports every accepted activation's
  settlement to the durable parent, so that wake turn produced a "Background
  subagent X finished and will do no further work unless you send it more" notice
  with the wake text as its closing message — delivered right after the lead's own
  instruction, which made the lead believe the instruction had been ignored and
  re-send it. It also cost one extra model request and left the wake text in the
  new context. Deferring removes all three problems.

## What the teammate sees after the reset

1. `system` — the re-rendered prompt (preset, persona, role, tools).
2. The short reset notice (the replacement node itself).
3. The lead's brief with the teammate's identity.
4. The lead's instruction — the first real input of the new context.
5. The `AGENTS.md` baseline and runtime context re-injected by the harness on the
   next pre-step.

## Edge cases

- **Bare Session ids.** `subagents.resolveName()` returns any single token as a
  Session id when no name matches, so a live target is authorized by the tree-root
  comparison.
- **A deferred reset lives in this Host process.** If DSH restarts before the
  teammate's next turn, the intent is dropped; repeat the call.
- **A surface with only the head** (a fresh Session with just the system prompt)
  has nothing to shadow: the tool only appends the brief and reports
  `shadowedEvents: 0`.
- **A parked inbox** is not discarded: pending next-step or next-turn input still
  runs after the reset, against the fresh context.
- **A resume that races the tool call** (the target becomes resident between the
  lookup and the record) is reset in place instead of being deferred.
- **A failed reset inside the creation listener** is contained: listener failures
  cannot fail the teammate's creation, so the failure is logged and the pending
  entry is dropped rather than retried on every later activation.
- **External subagents** (ACP, SDK, Claude Code, Codex) have no in-process Session
  this plugin can write; the manager refuses them.
- **Ordering with `dsh-mcp-toggle`.** A cold-resumed teammate may receive the full
  MCP tool set for its first request in the current profile; that is an independent
  issue in the toggle plugin, not a consequence of this reset.

## Install

- **Plugins → Add plugin** and paste this repository URL, or add the marketplace
  index source
  `https://raw.githubusercontent.com/mark99i/dsh-subagent-context-reset/main/market/index.json`
  in the Discover tab (requires the plugin-market bundle).
- For local development the composed profile can link the checkout instead
  (`link:/path/to/this/directory`). The loader resolves the harness's
  `@deepseek-ai/*` packages to the running installation through `peerDependencies`;
  the only library dependency is `@deepseek-ai/schemastery`, which a linked
  checkout needs available in its own `node_modules` (a plain clone uses the test
  loader shim).

## Tests

`npm test` runs the unit suite (`node --test`) with `test/loader.mjs`, a test-only
module-resolution shim that maps `@deepseek-ai/*` to the DSH installation. The suite
covers the registration gate, the immediate and deferred paths, the refusal cases
(running, outside the tree, self, descendant), the regression that a deferred reset
never wakes the target, single application of a pending reset, the failure
containment, the racing resume, and a real surface fold (`@deepseek-ai/dsh-session`
on 0.2.x, `@deepseek-ai/dsh-session-store` on 0.3.x) proving the replacement is
accepted, the log keeps the shadowed events, and the system head is protected. The
suite passes against both lines; `DSH_MODULES` selects the installation to resolve
packages from. No network, no running Host.

## Verification status

Verified on DSH 0.2.2-rc.5 and 0.3.0-rc.2 with the deferred design.

- **DSH 0.2.2-rc.5**: a teammate was asked to read a file containing a unique token
  and report it. `subagent_context_reset` returned `mode: "deferred"` and did not
  wake it; the instruction sent right after the call resumed the teammate, the
  reset landed before that input (the log kept the earlier rows and gained the
  replacement plus the brief), `AGENTS.md` was re-injected, and the teammate
  answered `NONE` when asked about the token. No synthetic turn and no settlement
  notice were produced by the reset itself.
- **DSH 0.3.0-rc.2** (headless): the same flow through the `AgentToolRegistry`
  visibility path. The reset result was `mode: "deferred"`; on the teammate's next
  resume the plugin logged `deferred reset applied … (3 events shadowed)`, the log
  kept the shadowed rows under one replacement, and the teammate answered `NONE`;
  the lead saw only the completion notices of its real turns.

## Limitations

- Local in-process teammates only.
- The reset changes the model-visible message surface only: the system prompt,
  durable `request/header` history, and the session title are untouched.
- The replacement node itself is not rendered by the stock Chat definitions (they
  match append-origin events only); the visible new content is the appended brief.
- A deferred reset is process-local, not durable.
- No DSH or library version is pinned: `engines.dsh` is `*`, and the only library
  dependency is `@deepseek-ai/schemastery` (`*`). Visibility uses the `when`
  registration predicate on 0.2.x and an `AgentToolRegistry` on 0.3.x. Harness
  packages come from the running installation through `peerDependencies`.
  Verified on DSH 0.2.2-rc.5 and 0.3.0-rc.2.
