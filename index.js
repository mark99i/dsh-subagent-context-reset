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
 * teammate is, and the instruction to wait. It uses this
 * plugin's own message source kind with `form: 'instructions'`, so the stock
 * Chat renderer shows it as a context row without any Client half. Workspace
 * instruction files (AGENTS.md) are not pushed here: `dsh-agent-instructions`
 * re-detects a missing baseline on the next `agent/pre-step` and re-injects the
 * chain itself.
 *
 * TIMING — NO SYNTHETIC TURN. A live Agent owns a writable Session; a teammate
 * that already settled was disposed and its Session is append-closed. Waking it
 * with a `sendMessage` would create a real activation whose settlement the
 * subagent manager reports to the parent as "background subagent finished",
 * right after the lead's own instruction — a misleading notice plus one wasted
 * model request. So a dormant target is never woken: the reset is deferred,
 * remembered for the host process, and applied from an `agent/created` listener
 * when the teammate is resumed for its next real turn. That listener runs after
 * the Session is entered and announced and before the resumed Agent's queued
 * input is admitted, so the replacement lands strictly before the new
 * instruction; the instruction then becomes the first message of the new
 * context. A resident idle target is reset in place inside `runMaintenance()`,
 * which claims the idle phase so no waking input can race the replacement. A
 * running target is refused: replacing the surface mid-turn would shadow the
 * tool call whose result the step is still going to append.
 *
 * SCOPE. `subagents.resolveName()` returns any bare token as a Session id, so a
 * live target is authorized by the tree-root comparison. Only the tree root (the
 * lead) sees the tool, through an `AgentToolRegistry` on DSH 0.3.x and the
 * `when` registration predicate on 0.2.x; a teammate cannot reset itself or a
 * sibling. A disposed target that is not a member is rejected by the subagent
 * manager during the cold resume.
 *
 * PENDING LIFETIME. The pending reset lives in this Host process. If DSH
 * restarts before the teammate's next turn, the intent is dropped; the caller
 * can simply repeat the call.
 *
 * @module dsh-subagent-context-reset
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm/message'
import { defineTool } from '@deepseek-ai/dsh-tools'
import * as toolsPipeline from '@deepseek-ai/dsh-tools/pipeline'
import z from '@deepseek-ai/schemastery'

/** Plugin label used in diagnostics; the Loader row id is separate. */
export const name = 'subagent-context-reset'

/** Host services this plugin needs at call time. */
export const inject = ['tools', 'agents', 'subagents']

/** Model-facing tool name. */
const TOOL_NAME = 'subagent_context_reset'

/** Message source kind this plugin owns for both of its message nodes. */
const SOURCE_KIND = 'subagent-context-reset'

/** Loader schema for the bundle row's `config`. */
export const Config = z.object({})

/** Error message of an unknown failure, without assuming an Error instance. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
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
 * Build the brief that replaces the teammate's conversation context. The project
 * directory and the Session id are deliberately omitted: the harness re-injects
 * the current working directory in its runtime-context snapshot after the reset,
 * and the Session id is runtime bookkeeping the teammate does not need.
 * @param options - display name and lead-authored brief text.
 * @param options.displayName - model-facing name the lead used.
 * @param options.brief - optional lead-authored brief; already trimmed.
 * @returns the model-facing brief text.
 */
function buildBrief({ displayName, brief }) {
  const lines = [
    'Context reset: the lead removed everything before this message from your context. '
      + 'Earlier work still exists in the session log the lead can see, but it is not part of your history.',
    `You are ${displayName}, a teammate in the lead's subagent tree.`,
    'Workspace instruction files (AGENTS.md) are re-added automatically when the composition loads them.',
  ]
  if (brief !== undefined && brief !== '') lines.push(`The lead's brief for you:\n${brief}`)
  lines.push(
    'Do not resume, repeat, or guess at earlier work. The lead will send its next instruction right after this reset.',
  )
  return lines.join('\n\n')
}

/**
 * Shadow the current conversation surface and append the replacement brief.
 * Safe only when no step is in flight for the target: the caller has claimed
 * either the idle phase (`runMaintenance`) or the creation announcement
 * (`agent/created`), and the Session is live in both cases.
 * @param agent - live target Agent whose Session is rewritten.
 * @param request - display name and brief.
 * @returns what the reset changed.
 */
function applyReset(agent, request) {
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
  const briefText = buildBrief({ displayName: request.displayName, brief: request.brief })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: briefText }],
    source: { kind: SOURCE_KIND, form: 'instructions' },
  }), { surfaceOp: 'append' })
  return { shadowedEvents }
}

/** Claim the idle phase of a resident target and rewrite its conversation surface. */
async function resetIdleTarget(agent, request) {
  // Throws synchronously when a turn or another maintenance task owns the agent.
  return agent.runMaintenance(async () => applyReset(agent, request))
}

/**
 * Register `subagent_context_reset`.
 * @param ctx - context carrying the tools, agent, subagent, and directory services.
 * @param config - validated row config (no options).
 */
export function apply(ctx, config = {}) {
  void config

  /** Resets waiting for the target's next activation, keyed by Session id. */
  const pendingResets = new Map()

  // Two tool-registration APIs are supported:
  //   0.3.x  — per-Agent visibility through AgentToolRegistry, included once;
  //   0.2.x  — global registration with the `when` predicate.
  // The pipeline subpath exists in both lines; only 0.3.x exports AgentToolRegistry.
  const RegistryCtor = toolsPipeline.AgentToolRegistry
  const perAgentVisibility = typeof RegistryCtor === 'function' && typeof ctx.tools.include === 'function'
  const visibleTools = perAgentVisibility ? new RegistryCtor() : undefined

  /** Whether one Agent is the root (the lead) of its subagent tree. */
  const isTreeRoot = (agent) => {
    try {
      return ctx.subagents.rootOf(agent).id === agent.id
    } catch {
      return false
    }
  }
  /** Per-Agent visibility: the tool reaches the tree root (the lead) only. */
  const syncVisibility = (agent) => {
    if (visibleTools !== undefined) visibleTools.set(agent, isTreeRoot(agent) ? [TOOL_NAME] : [])
  }
  const syncAllVisibility = () => {
    if (visibleTools === undefined) return
    for (const agent of ctx.agents.list()) syncVisibility(agent)
  }

  // A deferred reset runs after the resumed Session is entered and announced,
  // and before the loop releases the input that caused the resume.
  ctx.on('agent/created', async (payload) => {
    const agent = payload.agent
    syncVisibility(agent)
    const request = pendingResets.get(agent.session.id)
    if (request === undefined) return
    pendingResets.delete(agent.session.id)
    try {
      const outcome = applyReset(agent, request)
      ctx.logger.info(
        `subagent_context_reset: deferred reset applied to "${agent.session.id}" (${outcome.shadowedEvents} events shadowed)`,
      )
    } catch (error) {
      // A listener failure must not fail the teammate's creation.
      ctx.logger.warn(
        `subagent_context_reset: could not apply the deferred reset to "${agent.session.id}": ${messageOf(error)}`,
      )
    }
  })

  /**
   * Reset one live, idle, in-tree target in place.
   * @param agent - live target Agent.
   * @param request - display name and brief.
   * @param callerRoot - the caller's live tree root, for the membership check.
   * @param targetId - target Session id, echoed in the result.
   * @returns the tool result.
   */
  async function resetNow(agent, request, callerRoot, targetId) {
    const targetRoot = treeRootOf(ctx, agent)
    if (targetRoot.id !== callerRoot.id) {
      throw new Error(
        `${request.displayName} is outside your subagent tree; only members of your own tree can be reset`,
      )
    }
    if (agent.status !== 'idle') {
      throw new Error(
        `${request.displayName} is running; ${TOOL_NAME} replaces model history between steps, so wait for it to `
        + 'settle or cancel it first',
      )
    }
    const outcome = await resetIdleTarget(agent, request)
    return {
      agent: request.displayName,
      sessionId: targetId,
      mode: 'immediate',
      applied: true,
      shadowedEvents: outcome.shadowedEvents,
    }
  }

  const tool = defineTool({
    name: TOOL_NAME,
    description:
      'Reset one teammate\'s conversation context without deleting its history. Everything after the rendered system '
      + 'prompt is hidden from the teammate\'s model history and replaced by a short notice plus a brief you supply; '
      + 'the session log and the Web UI transcript keep every earlier message. Use list_agents for the name. '
      + 'Use this to clear the context of previous tasks when the new task is not related to them.',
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
          + 'standing constraint. Prefer a few short lines; the reset teammate starts from this text.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          agent: { type: 'string', required: true },
          sessionId: { type: 'string', required: true },
          mode: { type: 'string', required: true, enum: ['immediate', 'deferred'] },
          applied: { type: 'boolean', required: true },
          shadowedEvents: { type: 'integer', required: true },
        },
      },
      render(_args, value) {
        if (value.mode === 'deferred') {
          return [{
            type: 'text',
            text: `context reset for ${value.agent} is deferred: it will be applied before that teammate's next turn. `
              + 'Send your instruction now; it becomes the first message of the new context.',
          }]
        }
        const hidden = value.shadowedEvents === 0
          ? 'no conversation events were left to hide'
          : `${value.shadowedEvents} conversation event${value.shadowedEvents === 1 ? '' : 's'} hidden from the model`
        return [{ type: 'text', text: `context reset for ${value.agent}: ${hidden}` }]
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
      const request = { displayName, brief }

      const live = ctx.agents.get(targetId)
      if (live !== undefined) {
        return await resetNow(live, request, callerRoot, targetId)
      }

      // A disposed teammate has an append-closed Session: remember the reset and
      // let the next real resume apply it, instead of waking the teammate with a
      // synthetic turn whose settlement would be reported back to the lead.
      pendingResets.set(targetId, request)
      // A concurrent resume may have landed between the lookup and the record.
      const raced = ctx.agents.get(targetId)
      if (raced !== undefined) {
        pendingResets.delete(targetId)
        return await resetNow(raced, request, callerRoot, targetId)
      }
      return {
        agent: displayName,
        sessionId: targetId,
        mode: 'deferred',
        applied: false,
        shadowedEvents: 0,
      }
    },
  })

  if (visibleTools !== undefined) {
    ctx.effect(() => visibleTools.register(tool), 'subagent-context-reset.register()')
    // Include after registration so a name conflict fails this plugin at load.
    ctx.tools.include(visibleTools)
    // Agents created before this plugin loaded receive no creation event.
    syncAllVisibility()
  } else {
    ctx.effect(
      () => ctx.tools.register(tool, {
        // Only the tree root (the lead) sees the tool; a teammate cannot reset itself or a sibling.
        when: ({ agent }) => agent !== undefined && isTreeRoot(agent),
      }),
      'subagent-context-reset.register()',
    )
  }
}
