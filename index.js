/**
 * dsh-subagent-context-reset — the `subagent_context_reset` Host plugin.
 *
 * WHAT IT DOES. A lead can drop one teammate's conversation from its model
 * history while the append-only Session log (and therefore the Web UI
 * transcript) keeps every message. The mechanism is not deletion: the tool
 * appends one `user/message` with `surfaceOp: { op: 'replace', startSeq,
 * endSeq }`, the marker the compaction seam already uses, so the previous
 * surface nodes are shadowed and replaced by a single short notice. The other
 * projection of the log — the human transcript — reads append-origin events and
 * keeps rendering every earlier row.
 *
 * SURFACE HEAD. The first surface node holds the rendered system prompt and the
 * Session surface fold refuses any non-`system/message` replacement covering it.
 * The reset therefore always rewrites nodes from index 1 to the end, which is
 * exactly what compaction ranges do; the system prompt is re-rendered on every
 * request and is not conversation state.
 *
 * AFTER THE RESET. One appended `user/message` carries the lead's brief: who the
 * teammate is, its project directory, and the instruction to wait. It uses this
 * plugin's own message source kind with `form: 'instructions'`, so the stock
 * Chat renderer shows it as a context row without any Client half. Workspace
 * instruction files (AGENTS.md) are not pushed here: `dsh-agent-instructions`
 * re-detects a missing baseline on the next `agent/pre-step` and re-injects the
 * chain itself.
 *
 * TIMING. A live Agent owns a writable Session; a teammate that already settled
 * was disposed and its Session is append-closed, so a `sendMessage` is what
 * makes the target writable again: it cold-resumes the child, and the reset is
 * applied from an `agent/created` listener, which runs after the Session is
 * entered and announced and before the loop releases the queued wake message.
 * A resident but idle target is reset inside `runMaintenance()`, which claims
 * the idle phase so no waking input can race the replacement. A running target
 * is refused: replacing the surface mid-turn would shadow the tool call whose
 * result the step is still going to append.
 *
 * SCOPE. `subagents.resolveName()` returns any bare token as a Session id, so
 * authority is checked twice: only the tree root (the lead) may call the tool at
 * all, and a live target must report the same tree root. A name that is not in
 * the caller's catalog is resolved by the subagent manager during the cold
 * resume, which refuses a non-member before any Session is written.
 *
 * @module @mark99i/dsh-subagent-context-reset
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm/message'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'

/** Plugin label used in diagnostics; the Loader row id is separate. */
export const name = 'subagent-context-reset'

/** Host services this plugin needs at call time. */
export const inject = ['tools', 'agents', 'subagents', 'workingDirectory']

/** Model-facing tool name. */
const TOOL_NAME = 'subagent_context_reset'

/** Message source kind this plugin owns for both of its message nodes. */
const SOURCE_KIND = 'subagent-context-reset'

/** Default wake prompt that carries the target through a cold resume. */
const DEFAULT_WAKE_TEXT =
  'Context was reset by the lead. Do not start, repeat, or resume any work. '
  + 'Wait for the lead\'s next instruction and answer nothing else.'

/** Loader schema for the bundle row's `config`. */
export const Config = z.object({
  // Delivered to a disposed teammate so it resumes and accepts the reset write.
  wakeText: z.string().default(DEFAULT_WAKE_TEXT),
})

/** Error message of an unknown failure, without assuming an Error instance. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Read the project directory for one Session, tolerating a missing provider. */
function directoryOf(ctx, session) {
  try {
    const directory = ctx.workingDirectory.get(session)
    return typeof directory === 'string' && directory !== '' ? directory : undefined
  } catch {
    return undefined
  }
}

/** Resolve the live tree root of one Agent, or throw a model-facing error. */
function treeRootOf(ctx, agent) {
  try {
    return ctx.subagents.rootOf(agent)
  } catch (error) {
    throw new Error(
      `${TOOL_NAME} needs a caller inside a live subagent tree (${messageOf(error)})`,
      { cause: error },
    )
  }
}

/**
 * Build the brief that replaces the teammate's conversation context.
 * @param options - display name, brief text, and the target Agent (live at write time).
 * @param options.ctx - plugin context providing the working-directory service.
 * @param options.displayName - model-facing name the lead used.
 * @param options.brief - optional lead-authored brief; already trimmed.
 * @param options.agent - live target Agent owning the Session being rewritten.
 * @returns the model-facing brief text.
 */
function buildBrief({ ctx, displayName, brief, agent }) {
  const session = agent.session
  const directory = directoryOf(ctx, session)
  const sessionId = typeof session.header?.id === 'string' ? session.header.id : undefined
  const lines = [
    'Context reset: the lead removed everything before this message from your context. '
      + 'Earlier work still exists in the session log the lead can see, but it is not part of your history.',
    `You are ${displayName}, a teammate in the lead's subagent tree.`,
  ]
  if (directory !== undefined) lines.push(`Project directory: ${directory}`)
  if (sessionId !== undefined) lines.push(`Your session id: ${sessionId}`)
  lines.push('Workspace instruction files (AGENTS.md) are re-added automatically when the composition loads them.')
  if (brief !== undefined && brief !== '') lines.push(`The lead's brief for you:\n${brief}`)
  lines.push(
    'Do not resume, repeat, or guess at earlier work. Wait for the lead\'s next instruction.',
  )
  return lines.join('\n\n')
}

/**
 * Shadow the current conversation surface and append the replacement brief.
 * Safe only when no step is in flight for the target: the caller has claimed
 * either the idle phase (`runMaintenance`) or the creation announcement
 * (`agent/created`), and the Session is live in both cases.
 * @param ctx - plugin context providing the working-directory service.
 * @param agent - live target Agent whose Session is rewritten.
 * @param request - display name, brief, and the observed node count for reporting.
 * @returns what the reset changed.
 */
function applyReset(ctx, agent, request) {
  const { session } = agent
  const nodes = session.surface.nodes
  let shadowedEvents = 0
  if (nodes.length > 1) {
    const startSeq = nodes[1]
    const endSeq = nodes[nodes.length - 1]
    const shadowedSeqs = nodes.slice(1)
    session.append('user/message', createUserMessage({
      content: [{
        type: 'text',
        text: 'Context reset: earlier conversation was removed from the model context by the lead.',
      }],
      source: { kind: SOURCE_KIND, form: 'notice', summary: 'Context reset by the lead' },
    }), {
      surfaceOp: { op: 'replace', startSeq, endSeq },
      // The surface fold requires every shadowed node to be cited.
      sourceEventSeqs: shadowedSeqs,
    })
    shadowedEvents = shadowedSeqs.length
  }
  const briefText = buildBrief({ ctx, displayName: request.displayName, brief: request.brief, agent })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: briefText }],
    source: { kind: SOURCE_KIND, form: 'instructions' },
  }), { surfaceOp: 'append' })
  return { shadowedEvents, briefPushed: true }
}

/** Claim the idle phase of a resident target and rewrite its conversation surface. */
async function resetIdleTarget(ctx, agent, request) {
  // Throws synchronously when a turn or another maintenance task owns the agent.
  return agent.runMaintenance(async () => applyReset(ctx, agent, request))
}

/**
 * Register `subagent_context_reset`.
 * @param ctx - context carrying the tools, agent, subagent, and directory services.
 * @param config - validated row config.
 */
export function apply(ctx, config = {}) {
  const wakeText = typeof config.wakeText === 'string' && config.wakeText.trim() !== ''
    ? config.wakeText.trim()
    : DEFAULT_WAKE_TEXT

  /** Resets waiting for one cold resume, keyed by the target Session id. */
  const pendingResets = new Map()

  // A pending reset runs after the Session is entered and announced, and before
  // the loop releases the wake message that caused the resume.
  ctx.on('agent/created', async (payload) => {
    const agent = payload.agent
    const request = pendingResets.get(agent.session.id)
    if (request === undefined) return
    pendingResets.delete(agent.session.id)
    try {
      request.outcome = { ok: true, ...applyReset(ctx, agent, request) }
    } catch (error) {
      // A listener failure must not fail the teammate's creation.
      request.outcome = { ok: false, error }
      ctx.logger.warn(
        `subagent_context_reset: could not reset "${agent.session.id}": ${messageOf(error)}`,
      )
    }
  })

  const tool = defineTool({
    name: TOOL_NAME,
    description:
      'Reset one teammate\'s conversation context without deleting its history. Everything after the rendered system '
      + 'prompt is hidden from the teammate\'s model history and replaced by a short notice plus a brief you supply; '
      + 'the session log and the Web UI transcript keep every earlier message. Use list_agents for the name. A '
      + 'finished teammate is disposed, so the tool wakes it with a short "wait for instructions" message first and '
      + 'applies the reset before that message enters its context; a running teammate is refused, and the target must '
      + 'be a member of your own subagent tree. The tool adds one model request for a cold teammate (the wake turn) '
      + 'and is available to the tree root only. Workspace instruction files are re-injected automatically by the '
      + 'instructions plugin on the next step.',
    parameters: {
      agent: {
        type: 'string',
        required: true,
        description: 'Teammate name from list_agents, such as reviewer or reviewer/checker.',
      },
      brief: {
        type: 'string',
        description:
          'What the teammate should know after the reset: its role, the project or task it belongs to, and any '
          + 'standing constraint. Prefer a few short lines; the resetted teammate starts from this text.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          agent: { type: 'string', required: true },
          sessionId: { type: 'string', required: true },
          mode: { type: 'string', required: true, enum: ['idle', 'awakened'] },
          applied: { type: 'boolean', required: true },
          shadowedEvents: { type: 'integer', required: true },
          wakeSent: { type: 'boolean', required: true },
        },
      },
      render(_args, value) {
        const hidden = value.shadowedEvents === 0
          ? 'no conversation events were left to hide'
          : `${value.shadowedEvents} conversation event${value.shadowedEvents === 1 ? '' : 's'} hidden from the model`
        const wake = value.wakeSent ? '; the teammate was woken and will wait for instructions' : ''
        return [{ type: 'text', text: `context reset for ${value.agent}: ${hidden}${wake}` }]
      },
    },
    async execute(args, exec) {
      const caller = exec.agent
      if (caller === undefined) {
        throw new Error(`${TOOL_NAME} requires a calling agent (exec.agent was undefined)`)
      }
      const displayName = args.agent.trim()
      if (displayName === '') {
        throw new Error('agent must be a non-empty name from list_agents')
      }
      const brief = args.brief === undefined ? '' : args.brief.trim()

      const callerRoot = treeRootOf(ctx, caller)
      if (callerRoot.id !== caller.id) {
        throw new Error(`${TOOL_NAME} is available to the tree root (the lead) only`)
      }

      // Resolves a member name, the root alias `lead`, or a bare Session id.
      const targetId = await ctx.subagents.resolveName(caller, displayName, exec.signal)
      if (targetId === caller.id) {
        throw new Error(`${TOOL_NAME} resets teammates, not the calling agent's own Session`)
      }

      const live = ctx.agents.get(targetId)
      if (live !== undefined) {
        const targetRoot = treeRootOf(ctx, live)
        if (targetRoot.id !== callerRoot.id) {
          throw new Error(`${displayName} is outside your subagent tree; only members of your own tree can be reset`)
        }
        if (live.status !== 'idle') {
          throw new Error(
            `${displayName} is running; ${TOOL_NAME} replaces model history between steps, so wait for it to settle `
            + 'or cancel it first',
          )
        }
        const request = { displayName, brief }
        const outcome = await resetIdleTarget(ctx, live, request)
        return {
          agent: displayName,
          sessionId: targetId,
          mode: 'idle',
          applied: true,
          shadowedEvents: outcome.shadowedEvents,
          wakeSent: false,
        }
      }

      // A disposed teammate has an append-closed Session: wake it so the reset
      // lands through the `agent/created` listener before its wake turn starts.
      const request = { displayName, brief, outcome: undefined }
      pendingResets.set(targetId, request)
      let wakeSent = false
      try {
        await ctx.subagents.sendMessage(caller, targetId, [{ type: 'text', text: wakeText }], {
          signal: exec.signal,
        })
        wakeSent = true
      } catch (error) {
        throw new Error(
          `cannot wake ${displayName} to reset its context: ${messageOf(error)}`,
          { cause: error },
        )
      } finally {
        if (!wakeSent) pendingResets.delete(targetId)
      }

      // No announced Agent means the target was already resident: reset it directly.
      if (pendingResets.has(targetId)) {
        pendingResets.delete(targetId)
        const resident = ctx.agents.get(targetId)
        if (resident === undefined) {
          throw new Error(
            `${displayName} accepted the wake message but has no live Agent, so its context could not be reset`,
          )
        }
        if (resident.status !== 'idle') {
          throw new Error(
            `${displayName} started working before the reset could be applied; retry after it settles`,
          )
        }
        const outcome = await resetIdleTarget(ctx, resident, request)
        return {
          agent: displayName,
          sessionId: targetId,
          mode: 'awakened',
          applied: true,
          shadowedEvents: outcome.shadowedEvents,
          wakeSent: true,
        }
      }

      if (request.outcome === undefined || !request.outcome.ok) {
        throw new Error(
          `${displayName} resumed but the context reset could not be applied`
          + (request.outcome === undefined ? '' : `: ${messageOf(request.outcome.error)}`),
        )
      }
      return {
        agent: displayName,
        sessionId: targetId,
        mode: 'awakened',
        applied: true,
        shadowedEvents: request.outcome.shadowedEvents,
        wakeSent: true,
      }
    },
  })

  ctx.effect(
    () => ctx.tools.register(tool, {
      // Only the tree root (the lead) sees the tool; a teammate cannot reset itself or a sibling.
      when: ({ agent }) => {
        if (agent === undefined) return false
        try {
          return ctx.subagents.rootOf(agent).id === agent.id
        } catch {
          return false
        }
      },
    }),
    'subagent-context-reset.register()',
  )
}
