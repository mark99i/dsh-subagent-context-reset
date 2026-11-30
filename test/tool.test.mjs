/**
 * Unit tests for the `subagent_context_reset` Host plugin.
 *
 * The fakes model only the contract the tool uses: a live-agent registry, a
 * subagent tree/name service, a working-directory service, and a Session whose
 * surface is an array of seqs. The real surface fold is covered by the live
 * end-to-end checks recorded in the README.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Config, apply } from '../index.js'

const ROOT_ID = 'session-root'
const TEAMMATE_ID = 'session-reviewer'
const SIBLING_ID = 'session-checker'
const STRANGER_ID = 'session-stranger'
const DORMANT_ID = 'session-dormant'

/** A fake Session whose surface nodes are the given seqs. */
function fakeSession(id, { nodes = [], directory = '/work/project', append } = {}) {
  const appended = []
  const session = {
    id,
    header: { id },
    directory,
    appended,
    surface: { nodes },
    append(type, data, opts) {
      if (append !== undefined) append(type, data, opts, appended)
      appended.push({ type, data, opts })
      return { type, seq: nodes.length + appended.length - 1, data, opts }
    },
  }
  return session
}

/** A fake live Agent with an idle maintenance phase. */
function fakeAgent(id, { status = 'idle', session = fakeSession(id), maintenanceError } = {}) {
  const agent = {
    id,
    status,
    session,
    async runMaintenance(task) {
      if (maintenanceError !== undefined) throw maintenanceError
      if (status !== 'idle') throw new Error(`agent "${id}" is not idle`)
      return task(new AbortController().signal)
    },
  }
  return agent
}

/**
 * Build a plugin context around a fake world.
 * @param options - tree roots, live agents, resolution table, wake behavior.
 * @returns the context plus the captured registration and listeners.
 */
function world({ roots, live = new Map(), names = new Map(), sendMessage } = {}) {
  const listeners = new Map()
  let registered
  const ctx = {
    logger: { warn() {} },
    workingDirectory: { get: session => session.directory ?? '/work/project' },
    agents: { get: id => live.get(id) },
    subagents: {
      async resolveName(_caller, name) {
        const resolved = names.get(name)
        if (resolved === undefined) throw new Error(`agent name "${name}" was not found`)
        return resolved
      },
      rootOf(agent) {
        const root = roots.get(agent.id)
        if (root === undefined) throw new Error('agent has no active runtime owner')
        return root
      },
      ...(sendMessage === undefined ? {} : { sendMessage }),
    },
    tools: {
      register(tool, options) {
        registered = { tool, options }
        return () => { registered = undefined }
      },
    },
    effect(fn) {
      return fn()
    },
    on(event, listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
      return () => {}
    },
  }
  apply(ctx, {})
  return {
    ctx,
    registered: () => registered,
    emitCreated: async (agent) => {
      for (const listener of listeners.get('agent/created') ?? []) {
        await listener({ agent, source: 'resume' })
      }
    },
  }
}

/** The standard one-lead, one-teammate tree. */
function oneTeammateWorld({ teammateStatus = 'idle', nodes = [0, 1, 2, 3] } = {}) {
  const root = fakeAgent(ROOT_ID)
  const teammate = fakeAgent(TEAMMATE_ID, {
    status: teammateStatus,
    session: fakeSession(TEAMMATE_ID, { nodes }),
  })
  const roots = new Map([[ROOT_ID, root], [TEAMMATE_ID, root]])
  const live = new Map([[ROOT_ID, root], [TEAMMATE_ID, teammate]])
  const names = new Map([['lead', ROOT_ID], ['reviewer', TEAMMATE_ID]])
  return { root, teammate, world: world({ roots, live, names }) }
}

/** Execute the registered tool as the given caller. */
async function run(registered, caller, args) {
  return registered.tool.execute(args, { agent: caller, signal: new AbortController().signal })
}

test('the tool is registered for the tree root only', () => {
  const { root, teammate, world: w } = oneTeammateWorld()
  const registered = w.registered()
  assert.equal(registered.tool.name, 'subagent_context_reset')
  assert.equal(registered.options.when({ agent: root }), true)
  assert.equal(registered.options.when({ agent: teammate }), false)
  assert.equal(registered.options.when({ agent: undefined }), false)
  // An agent whose runtime owner is unavailable is not offered the tool.
  const orphan = fakeAgent('session-orphan')
  assert.equal(registered.options.when({ agent: orphan }), false)
})

test('an idle resident teammate has its history replaced and gets the brief', async () => {
  const { root, teammate, world: w } = oneTeammateWorld({ nodes: [0, 1, 2, 3] })
  const result = await run(w.registered(), root, {
    agent: 'reviewer',
    brief: 'You review bundle packaging in this workspace.',
  })
  assert.deepEqual(result, {
    agent: 'reviewer',
    sessionId: TEAMMATE_ID,
    mode: 'idle',
    applied: true,
    shadowedEvents: 3,
    wakeSent: false,
  })
  const [replacement, brief] = teammate.session.appended
  assert.equal(replacement.type, 'user/message')
  assert.deepEqual(replacement.opts.surfaceOp, { op: 'replace', startSeq: 1, endSeq: 3 })
  assert.deepEqual(replacement.opts.sourceEventSeqs, [1, 2, 3])
  assert.equal(replacement.data.source.kind, 'subagent-context-reset')
  assert.equal(teammate.session.surface.nodes[0], 0)
  assert.equal(brief.opts.surfaceOp, 'append')
  const briefText = brief.data.content.map(block => block.text).join('\n')
  assert.match(briefText, /You review bundle packaging/)
  assert.match(briefText, /\/work\/project/)
  assert.match(briefText, /reviewer/)
  assert.match(briefText, /Wait for the lead's next instruction/)
})

test('a surface with only the head pushes the brief without a replacement', async () => {
  const { root, teammate, world: w } = oneTeammateWorld({ nodes: [0] })
  const result = await run(w.registered(), root, { agent: 'reviewer' })
  assert.equal(result.shadowedEvents, 0)
  assert.equal(teammate.session.appended.length, 1)
  assert.equal(teammate.session.appended[0].opts.surfaceOp, 'append')
})

test('a running teammate is refused', async () => {
  const { root, world: w } = oneTeammateWorld({ teammateStatus: 'running' })
  await assert.rejects(
    () => run(w.registered(), root, { agent: 'reviewer' }),
    /is running; subagent_context_reset replaces model history between steps/,
  )
})

test('a target outside the caller tree is refused', async () => {
  const root = fakeAgent(ROOT_ID)
  const strangerRoot = fakeAgent('session-other-root')
  const stranger = fakeAgent(STRANGER_ID)
  const roots = new Map([[ROOT_ID, root], [STRANGER_ID, strangerRoot]])
  const live = new Map([[ROOT_ID, root], [STRANGER_ID, stranger]])
  const names = new Map([['lead', ROOT_ID], ['stranger', STRANGER_ID]])
  const w = world({ roots, live, names })
  await assert.rejects(
    () => run(w.registered(), root, { agent: 'stranger' }),
    /outside your subagent tree/,
  )
})

test('the lead cannot reset its own session', async () => {
  const { root, world: w } = oneTeammateWorld()
  await assert.rejects(
    () => run(w.registered(), root, { agent: 'lead' }),
    /not the calling agent's own Session/,
  )
})

test('a teammate cannot reset the lead', async () => {
  const { teammate, world: w } = oneTeammateWorld()
  await assert.rejects(
    () => run(w.registered(), teammate, { agent: 'lead' }),
    /available to the tree root \(the lead\) only/,
  )
})

test('a disposed teammate is woken and reset before its wake turn starts', async () => {
  const root = fakeAgent(ROOT_ID)
  const dormantSession = fakeSession(DORMANT_ID, { nodes: [0, 1, 2] })
  const roots = new Map([[ROOT_ID, root], [DORMANT_ID, root]])
  const live = new Map([[ROOT_ID, root]])
  const names = new Map([['lead', ROOT_ID], ['dormant', DORMANT_ID]])
  const wakes = []
  let w
  const sendMessage = async (_caller, targetId, content) => {
    wakes.push({ targetId, content })
    // A cold resume announces the restored Agent before the message is admitted.
    const restored = fakeAgent(targetId, { session: dormantSession })
    live.set(targetId, restored)
    roots.set(targetId, root)
    await w.emitCreated(restored)
    return 'message-1'
  }
  w = world({ roots, live, names, sendMessage })
  const result = await run(w.registered(), root, { agent: 'dormant', brief: 'Ship the report.' })
  assert.deepEqual(result, {
    agent: 'dormant',
    sessionId: DORMANT_ID,
    mode: 'awakened',
    applied: true,
    shadowedEvents: 2,
    wakeSent: true,
  })
  assert.equal(wakes.length, 1)
  assert.equal(wakes[0].targetId, DORMANT_ID)
  assert.equal(wakes[0].content[0].type, 'text')
  assert.match(wakes[0].content[0].text, /Context was reset by the lead/)
  assert.deepEqual(
    dormantSession.appended.map(event => event.opts.surfaceOp === 'append' ? 'append' : 'replace'),
    ['replace', 'append'],
  )
})

test('a wake that finds the teammate already resident resets it directly', async () => {
  const root = fakeAgent(ROOT_ID)
  const dormantSession = fakeSession(DORMANT_ID, { nodes: [0, 1] })
  const roots = new Map([[ROOT_ID, root], [DORMANT_ID, root]])
  const live = new Map([[ROOT_ID, root]])
  const names = new Map([['lead', ROOT_ID], ['dormant', DORMANT_ID]])
  const sendMessage = async (_caller, targetId) => {
    // Resident without a new creation announcement.
    live.set(targetId, fakeAgent(targetId, { session: dormantSession }))
    return 'message-1'
  }
  const w = world({ roots, live, names, sendMessage })
  const result = await run(w.registered(), root, { agent: 'dormant' })
  assert.equal(result.mode, 'awakened')
  assert.equal(result.applied, true)
  assert.equal(result.shadowedEvents, 1)
})

test('a wake failure is reported and leaves no pending reset', async () => {
  const root = fakeAgent(ROOT_ID)
  const roots = new Map([[ROOT_ID, root], [DORMANT_ID, root]])
  const live = new Map([[ROOT_ID, root]])
  const names = new Map([['lead', ROOT_ID], ['dormant', DORMANT_ID]])
  const sendMessage = async () => {
    throw new Error('subagent "session-dormant" has no supported continuation state')
  }
  const w = world({ roots, live, names, sendMessage })
  await assert.rejects(
    () => run(w.registered(), root, { agent: 'dormant' }),
    /cannot wake dormant to reset its context/,
  )
  // The failed wake must not leave a reset that a later unrelated creation applies.
  const unrelated = fakeAgent(DORMANT_ID, { session: fakeSession(DORMANT_ID, { nodes: [0, 1] }) })
  await w.emitCreated(unrelated)
  assert.equal(unrelated.session.appended.length, 0)
})

test('a reset failure during creation is contained and reported to the caller', async () => {
  const root = fakeAgent(ROOT_ID)
  const failingSession = fakeSession(DORMANT_ID, {
    nodes: [0, 1],
    append() { throw new Error('surface replace: end seq is not on the surface') },
  })
  const roots = new Map([[ROOT_ID, root], [DORMANT_ID, root]])
  const live = new Map([[ROOT_ID, root]])
  const names = new Map([['lead', ROOT_ID], ['dormant', DORMANT_ID]])
  let w
  const sendMessage = async (_caller, targetId) => {
    const restored = fakeAgent(targetId, { session: failingSession })
    live.set(targetId, restored)
    // Must not throw: a listener failure cannot fail the teammate's creation.
    await w.emitCreated(restored)
    return 'message-1'
  }
  w = world({ roots, live, names, sendMessage })
  await assert.rejects(
    () => run(w.registered(), root, { agent: 'dormant' }),
    /resumed but the context reset could not be applied/,
  )
})

test('Config carries only the wake text with a usable default', () => {
  const resolved = new Config({})
  assert.equal(typeof resolved.wakeText, 'string')
  assert.match(resolved.wakeText, /wait for the lead's next instruction/i)
})
