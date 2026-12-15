# dsh-subagent-context-reset

The **`subagent_context_reset`** tool for DeepSeek Harness: the lead drops one
teammate's conversation from the **model history** while the session log — and
therefore the Web UI transcript — keeps every earlier message.

Nothing is deleted. The tool appends one `user/message` carrying the stock surface
replacement the compaction seam already uses
(`surfaceOp: { op: 'replace', startSeq, endSeq }`), which shadows the current
model-visible history, then appends a replacement brief: who the teammate is and a
line saying the next instruction follows.
A Session is event-sourced into two projections — the surface the model reads and
the human transcript that reads append-origin events — and only the first one is
rewritten.

- **One tool, one Host row.** No command, no Client module, no projection, no
  system-prompt text, no configuration.
- **Lead-only, own tree only.** Visible to the tree root; a live target must report
  the same tree root. A teammate cannot reset itself, a sibling, or an agent above
  it.
- **The system prompt survives.** The surface head holds the rendered prompt and
  the fold refuses any non-`system/message` replacement covering node 0, so the
  reset rewrites everything after it.
- **The brief renders in the chat.** It carries this plugin's message source kind
  with `form: 'instructions'`, so the stock Chat shows it as a context row without
  any Client module.
- **`AGENTS.md` comes back by itself**, re-injected by `dsh-agent-instructions` on
  the next `agent/pre-step`; pushing a copy here would duplicate it.
- **A resident idle teammate is reset immediately** inside `runMaintenance()`,
  which claims the idle phase so a waking input cannot race the replacement.
- **A disposed teammate is not woken.** Its Session is append-closed, so the reset
  is **deferred**: the tool remembers it for this Host process and the reset is
  applied from an `agent/created` listener when the teammate is resumed for its
  next real turn — after the Session is entered and announced, before the resumed
  Agent's input is admitted. Deliberately no synthetic wake turn is created, so the
  reset adds **no model request** and produces **no "background subagent finished"
  notice** of its own; the lead's instruction is sent right after the call and
  becomes the first message of the new context.
- **A running teammate is refused** — replacing the surface mid-turn would shadow
  the tool call whose result the step still has to append.

## Usage

```
subagent_context_reset({
  agent: "reviewer",        // name from list_agents
  brief: "You review the DSH plugin bundle in this workspace. Report findings only.",
})
```

Then send the teammate its instruction (for example with `send_message`). Result:

```json
{
  "agent": "reviewer",
  "sessionId": "session-…",
  "mode": "deferred",
  "applied": false,
  "shadowedEvents": 0
}
```

`mode: "immediate"` means a resident teammate was reset in place, and
`shadowedEvents` counts the previous model-visible events now hidden.
`mode: "deferred"` means the teammate was disposed: the reset applies before its
next turn, and the instruction sent after the call is the first message of the new
context.

## Behavior and edge cases

- **No synthetic turn.** The previous design woke a disposed teammate with a
  "wait for instructions" message; that real activation was reported back to the
  lead as a finished background subagent right after the lead's own instruction,
  which made the lead believe the instruction was ignored. Deferring removes both
  the extra model request and that misleading notice.
- **A deferred reset lives in this Host process.** If DSH restarts before the
  teammate's next turn, the intent is dropped; repeat the call.
- **A parked inbox is kept**: pending next-step or next-turn input still runs after
  the reset, against the fresh context.
- **Bare Session ids** are accepted by name resolution, so a live target is
  authorized by the tree-root comparison.
- **Nothing is deleted**: earlier events stay in the append-only log, and a later
  resume replays the same folded surface.
- **External subagents** (ACP, SDK, Claude Code, Codex) have no in-process Session
  this plugin can write; the manager refuses them.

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
is version-agnostic and passes against 0.2.x and 0.3.x installations: point
`DSH_MODULES` at another installation's `node_modules` to run it there (the default
is the globally installed DSH). It covers the tool-visibility gate, the immediate and
deferred paths, every refusal case, the "a deferred reset never wakes the target"
regression, single application, the failure containment, and an integration test
against the real surface fold (`@deepseek-ai/dsh-session` on 0.2.x,
`@deepseek-ai/dsh-session-store` on 0.3.x): the replacement is accepted, the log
keeps the shadowed events, the system head is protected. No network, no running
Host.

## Verification status

Verified on DSH 0.2.2-rc.5 and 0.3.0-rc.2 with the deferred design.

- **DSH 0.2.2-rc.5** (web profile): a teammate read a file with a unique token and
  reported it; `subagent_context_reset` returned `mode: "deferred"` without waking
  it; the instruction sent right after the call resumed the teammate, the reset
  landed first (the log kept the earlier rows and gained the replacement plus the
  brief), `AGENTS.md` was re-injected, and the teammate answered `NONE` when asked
  about the token — no synthetic turn and no settlement notice from the reset
  itself.
- **DSH 0.3.0-rc.2** (headless profile): the same flow through the new
  `AgentToolRegistry` visibility path. The lead's `subagent_context_reset` returned
  `mode: "deferred"`; the reset was applied when the teammate resumed for the next
  turn (the plugin logged `deferred reset applied … (3 events shadowed)`, the log
  kept `9..14` shadowed by one replacement, and the teammate replied `NONE`); the
  lead received only the two completion notices of its real turns, none between
  the reset and its instruction.

## Limitations

- Local in-process teammates only.
- The reset changes the model-visible message surface only: the system prompt,
  durable `request/header` history, and the session title are untouched.
- The replacement node is not rendered by the stock Chat definitions; the visible
  new content is the appended brief.
- A deferred reset is process-local (see above).
- No DSH or library version is pinned: `engines.dsh` is `*`, and the only library
  dependency is `@deepseek-ai/schemastery` (`*`). On 0.2.x the tool is registered
  with the `when` predicate; on 0.3.x through an `AgentToolRegistry` (0.3 removed
  the registration predicate). Harness packages are resolved from the running
  installation (`peerDependencies`). Verified on DSH 0.2.2-rc.5 and 0.3.0-rc.2.

Full details: [docs/DETAIL.md](docs/DETAIL.md) · По-русски: [README.ru.md](README.ru.md)
