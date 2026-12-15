/**
 * Unit tests for the `subagent_context_reset` Host plugin.
 *
 * The fakes model only the contract the tool uses: a live-agent registry, a
 * subagent tree/name service, a working-directory service, and a Session whose
 * surface is an array of seqs. The real surface fold is covered by
 * `session-contract.test.mjs`; the resume ordering that makes a deferred reset
 * land before the next instruction is covered by the live checks in the README.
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
  return {
    id,
    status,
    session,
    async runMaintenance(task) {
      if (maintenanceError !== undefined) throw maintenanceError
      if (status !== 'idle') throw new Error(`agent "${id}" is not idle`)
      return task(new AbortController().signal)
    },
  }
}

/**
 * Build a plugin context around a fake world.
 * @param options - tree roots, live agents, resolution table, and wake spy.
 * @returns the context plus the captured registration and an `agent/created` emitter.
 */
function world({ roots, live = new Map(), names = new Map(), onWake } = {}) {
  const listeners = new Map()
  let included
  let legacy
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { get: id => live.get(id), list: () => [...live.values()] },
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
      // Any wake attempt fails the test: a deferred reset must never resume the
      // target with a synthetic turn.
      async sendMessage(...args) {
        if (onWake !== undefined) onWake(...args)
        throw new Error('unexpected sendMessage: a deferred reset must not wake the target')
      },
    },
    tools: {
      // DSH 0.3.x: per-Agent visibility through an included registry.
      include(registry) {
        included = registry
        return () => { if (included === registry) included = undefined }
      },
      // DSH 0.2.x: global registration with the `when` predicate.
      register(tool, options) {
        legacy = { tool, options }
        return () => { if (legacy?.tool === tool) legacy = undefined }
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
    /** Tool names the given Agent currently sees (whichever registration API the running DSH supports). */
    visibleTo: (agent) => {
      if (included !== undefined) return included.getAll(agent).map(tool => tool.name)
      if (legacy === undefined) return []
      let visible = false
      try {
        visible = legacy.options?.when?.({ agent }) === true
      } catch {
        visible = false
      }
      return visible ? [legacy.tool.name] : []
    },
    registered: () => {
      const fromRegistry = included !== undefined
        ? [...new Set([...live.values()].flatMap(agent => included.getAll(agent) ?? []))]
        : []
      return { tool: fromRegistry.find(tool => tool.name === 'subagent_context_reset') ?? legacy?.tool }
    },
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
  return { root, teammate, roots, live, names, world: world({ roots, live, names }) }
}

/** Execute the registered tool as the given caller. */
async function run(registered, caller, args) {
  return registered.tool.execute(args, { agent: caller, signal: new AbortController().signal })
}

test('the tool is visible to the tree root only', async () => {
  const { root, teammate, roots, live, world: w } = oneTeammateWorld()
  assert.deepEqual(w.visibleTo(root), ['subagent_context_reset'])
  assert.deepEqual(w.visibleTo(teammate), [])
  // An agent whose runtime owner is unavailable is not offered the tool.
  const orphan = fakeAgent('session-orphan')
  live.set(orphan.id, orphan)
  await w.emitCreated(orphan)
  assert.deepEqual(w.visibleTo(orphan), [])
  // An agent created after the plugin loaded is synced on its creation event.
  const lateRoot = fakeAgent('session-late-root')
  roots.set(lateRoot.id, lateRoot)
  live.set(lateRoot.id, lateRoot)
  await w.emitCreated(lateRoot)
  assert.deepEqual(w.visibleTo(lateRoot), ['subagent_context_reset'])
  // A late teammate stays without the tool.
  const lateTeammate = fakeAgent('session-late-teammate')
  roots.set(lateTeammate.id, lateRoot)
  live.set(lateTeammate.id, lateTeammate)
  await w.emitCreated(lateTeammate)
  assert.deepEqual(w.visibleTo(lateTeammate), [])
})

test('an idle resident teammate is reset immediately and gets the brief', async () => {
  const { root, teammate, world: w } = oneTeammateWorld({ nodes: [0, 1, 2, 3] })
  const result = await run(w.registered(), root, {
    agent: 'reviewer',
    brief: 'You review bundle packaging in this workspace.',
  })
  assert.deepEqual(result, {
    agent: 'reviewer',
    sessionId: TEAMMATE_ID,
    mode: 'immediate',
    applied: true,
    shadowedEvents: 3,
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
  assert.match(briefText, /reviewer/)
  assert.match(briefText, /The lead will send its next instruction/)
  // The runtime-context snapshot carries the directory, and the Session id is
  // runtime bookkeeping: the brief must not repeat either.
  assert.doesNotMatch(briefText, /Project directory/)
  assert.doesNotMatch(briefText, /session id/i)
})

test('a surface with only the head pushes the brief without a replacement', async () => {
  const { root, teammate, world: w } = oneTeammateWorld({ nodes: [0] })
  const result = await run(w.registered(), root, { agent: 'reviewer' })
  assert.equal(result.mode, 'immediate')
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

test('a disposed teammate gets a deferred reset and is never woken', async () => {
  const root = fakeAgent(ROOT_ID)
  const roots = new Map([[ROOT_ID, root], [DORMANT_ID, root]])
  const live = new Map([[ROOT_ID, root]])
  const names = new Map([['lead', ROOT_ID], ['dormant', DORMANT_ID]])
  const w = world({ roots, live, names })
  const result = await run(w.registered(), root, { agent: 'dormant', brief: 'Ship the report.' })
  assert.deepEqual(result, {
    agent: 'dormant',
    sessionId: DORMANT_ID,
    mode: 'deferred',
    applied: false,
    shadowedEvents: 0,
  })
  // Nothing was written and no synthetic activation was requested.
  assert.equal(live.size, 1)
})

test('the deferred reset is applied once, from the next activation, before its input', async () => {
  const root = fakeAgent(ROOT_ID)
  const dormantSession = fakeSession(DORMANT_ID, { nodes: [0, 1, 2] })
  const roots = new Map([[ROOT_ID, root], [DORMANT_ID, root]])
  const live = new Map([[ROOT_ID, root]])
  const names = new Map([['lead', ROOT_ID], ['dormant', DORMANT_ID]])
  const w = world({ roots, live, names })
  await run(w.registered(), root, { agent: 'dormant', brief: 'Ship the report.' })
  assert.equal(dormantSession.appended.length, 0)

  // The next real resume announces the restored Agent; the reset runs there.
  const restored = fakeAgent(DORMANT_ID, { session: dormantSession })
  live.set(DORMANT_ID, restored)
  await w.emitCreated(restored)
  assert.deepEqual(
    dormantSession.appended.map(event => event.opts.surfaceOp === 'append' ? 'append' : 'replace'),
    ['replace', 'append'],
  )
  const briefText = dormantSession.appended[1].data.content.map(block => block.text).join('\n')
  assert.match(briefText, /Ship the report/)

  // A second activation must not apply it again.
  const again = fakeAgent(DORMANT_ID, { session: fakeSession(DORMANT_ID, { nodes: [0, 1] }) })
  await w.emitCreated(again)
  assert.equal(again.session.appended.length, 0)
})

test('a deferred reset that fails during creation is contained and dropped', async () => {
  const root = fakeAgent(ROOT_ID)
  const failingSession = fakeSession(DORMANT_ID, {
    nodes: [0, 1],
    append() { throw new Error('surface replace: end seq is not on the surface') },
  })
  const roots = new Map([[ROOT_ID, root], [DORMANT_ID, root]])
  const live = new Map([[ROOT_ID, root]])
  const names = new Map([['lead', ROOT_ID], ['dormant', DORMANT_ID]])
  const w = world({ roots, live, names })
  await run(w.registered(), root, { agent: 'dormant' })
  const restored = fakeAgent(DORMANT_ID, { session: failingSession })
  live.set(DORMANT_ID, restored)
  // Listener failures cannot fail the teammate's creation.
  await w.emitCreated(restored)
  // The pending entry is consumed, so a later activation does not retry it.
  const later = fakeAgent(DORMANT_ID, { session: fakeSession(DORMANT_ID, { nodes: [0, 1] }) })
  await w.emitCreated(later)
  assert.equal(later.session.appended.length, 0)
})

test('a resume that lands between lookup and record application resets in place', async () => {
  const root = fakeAgent(ROOT_ID)
  const dormantSession = fakeSession(DORMANT_ID, { nodes: [0, 1] })
  const restored = fakeAgent(DORMANT_ID, { session: dormantSession })
  const roots = new Map([[ROOT_ID, root], [DORMANT_ID, root]])
  const live = new Map([[ROOT_ID, root]])
  const names = new Map([['lead', ROOT_ID], ['dormant', DORMANT_ID]])
  const w = world({ roots, live, names })
  // Simulate a concurrent resume by making the second registry lookup see a live agent.
  let lookups = 0
  ctxAgentsGetOverride(w.ctx, () => { lookups += 1 }, () => {
    if (lookups >= 2) live.set(DORMANT_ID, restored)
  })
  const result = await run(w.registered(), root, { agent: 'dormant' })
  assert.equal(result.mode, 'immediate')
  assert.equal(result.applied, true)
  assert.equal(dormantSession.appended.length, 2)
})

/** Wrap one world's `agents.get` so the test can model a resume racing the lookup. */
function ctxAgentsGetOverride(ctx, onGet, beforeEach) {
  const original = ctx.agents.get
  ctx.agents.get = id => {
    onGet(id)
    beforeEach(id)
    return original(id)
  }
}

test('Config takes no options', () => {
  assert.deepEqual({ ...new Config({}) }, {})
})
