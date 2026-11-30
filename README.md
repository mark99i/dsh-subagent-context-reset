# dsh-subagent-context-reset

The **`subagent_context_reset`** tool for DeepSeek Harness: the lead drops one
teammate's conversation from the **model history** while the session log — and
therefore the Web UI transcript — keeps every earlier message.

Nothing is deleted. The tool appends one `user/message` carrying the stock surface
replacement the compaction seam already uses
(`surfaceOp: { op: 'replace', startSeq, endSeq }`), which shadows the current
model-visible history, then appends a replacement brief: who the teammate is, its
project directory, its session id, and the instruction to wait. A Session is
event-sourced into two projections — the surface the model reads and the human
transcript that reads append-origin events — and only the first one is rewritten.

- **One tool, one Host row.** No command, no Client module, no projection, no
  system-prompt text.
- **Lead-only, own tree only.** Visible to the tree root; the target must report the
  same tree root. A teammate cannot reset itself, a sibling, or an agent above it.
- **The system prompt survives.** The surface head holds the rendered prompt and
  the fold refuses any non-`system/message` replacement covering node 0, so the
  reset rewrites everything after it.
- **The brief renders in the chat.** It carries this plugin's message source kind
  with `form: 'instructions'`, so the stock Chat shows it as a context row without
  any Client module.
- **`AGENTS.md` comes back by itself**, re-injected by `dsh-agent-instructions` on
  the next `agent/pre-step`; pushing a copy here would duplicate it.
- **Running teammates are refused** — the replacement happens between steps.
  A **resident idle** teammate is reset inside `runMaintenance()`; a **disposed**
  one is first woken with a short wait message and reset from an `agent/created`
  listener before that message enters its context (one extra model request, whose
  answer is not reported to the lead).

## Usage

```
subagent_context_reset({
  agent: "reviewer",        // name from list_agents
  brief: "You review the DSH plugin bundle in this workspace. Report findings only.",
})
```

Result:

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

`mode: "idle"` means a resident teammate was reset in place; `"awakened"` means a
disposed one was woken for the write. `shadowedEvents` is the number of previous
model-visible events now hidden.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `wakeText` | "Context was reset by the lead. Do not start, repeat, or resume any work. Wait for the lead's next instruction and answer nothing else." | The message that revives a disposed teammate so the reset has a writable Session. |

## Behavior and edge cases

- **A teammate between turns is disposed.** Only a live Agent owns a writable
  Session; the wake message is what makes the target appendable again, and the
  reset lands before it is claimed.
- **A running teammate is refused**, because a mid-turn replacement would shadow
  the tool call whose result the step still has to append.
- **A parked inbox is kept**: pending next-step or next-turn input still runs after
  the reset, against the fresh context.
- **Bare Session ids** are accepted by name resolution, so authority is always the
  tree-root comparison; a disposed target is authorized by the subagent manager
  during the cold resume.
- **Nothing is deleted**: earlier events stay in the append-only log, and a later
  resume replays the same folded surface.
- **External subagents** (ACP, SDK, Claude Code, Codex) have no in-process Session
  this plugin can write and are refused by the manager.

## Install

- **Plugins → Add plugin** and paste this repository URL, or add the marketplace
  index source
  `https://raw.githubusercontent.com/mark99i/dsh-subagent-context-reset/main/market/index.json`
  in the Discover tab (requires the plugin-market bundle).
- For local development the composed profile can link the checkout instead
  (`link:/path/to/this/directory`). The plugin's `@deepseek-ai/*` imports resolve
  from the DSH installation; `node_modules/@deepseek-ai/*` symlinks cover a linked
  local directory, and the test loader shim covers a bare clone.

## Tests

`npm test` runs the unit suite (`node --test`) with `test/loader.mjs`, a test-only
module-resolution shim that maps `@deepseek-ai/*` to the DSH installation. It
covers the registration gate, the idle and awakened paths, every refusal case, the
failure containment, and an integration test against the real
`@deepseek-ai/dsh-session` surface fold (the replacement is accepted, the log keeps
the shadowed events, the system head is protected). No network, no running Host.

## Verification status

Live check on DSH 0.2.2-rc.5: a teammate read a file with a unique token and
reported it; `subagent_context_reset` then woke the disposed teammate and reset it.
Its log kept the earlier rows and gained the replacement plus the brief; `AGENTS.md`
was re-injected after the reset; asked about the token afterwards, the teammate
answered `NONE` — the token was gone from the model surface and still present in
the append-only log.

## Limitations

- Local in-process teammates only.
- The reset changes the model-visible message surface only: the system prompt,
  durable `request/header` history, and the session title are untouched.
- The replacement node is not rendered by the stock Chat definitions; the visible
  new content is the appended brief.
- The plugin depends on `ctx.agents`, `ctx.subagents`, and `ctx.workingDirectory`,
  so `engines.dsh` is bounded to the `0.2.x` line it was tested against.

Full details: [docs/DETAIL.md](docs/DETAIL.md) · По-русски: [README.ru.md](README.ru.md)
