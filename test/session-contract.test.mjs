/**
 * Integration test against the real DSH Session surface fold.
 *
 * The unit tests use fake Sessions; this file proves that the two events this
 * plugin appends — the `replace` marker and the appended brief — are accepted by
 * the shipped surface contract, and that the earlier events stay in the
 * append-only log while the derived model history loses them.
 *
 * It runs against both supported DSH lines: 0.2.x exports `foldSurface` from
 * `@deepseek-ai/dsh-session`, 0.3.x from `@deepseek-ai/dsh-session-store`. The
 * event vocabulary is Session format v4 in both.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { deriveEventMessage } from '@deepseek-ai/dsh-session'

let foldSurface
try {
  ({ foldSurface } = await import('@deepseek-ai/dsh-session-store'))
} catch {
  ({ foldSurface } = await import('@deepseek-ai/dsh-session'))
}

const SOURCE_KIND = 'subagent-context-reset'
const TIME = 1_700_000_000_000

/** One durable event envelope for the surface-fold replay. */
function event(seq, type, data, extra = {}) {
  return { type, seq, time: TIME + seq, data: { id: `id-${seq}`, ...data }, ...extra }
}

/** Build a log with a system head and earlier conversation, including the token. */
function seededEvents() {
  return [
    event(0, 'system/message', {
      message: {
        id: 'sys-1',
        role: 'system',
        content: [{ type: 'text', text: 'You are reviewer, a teammate.' }],
        source: { kind: 'system-prompt' },
      },
    }, { surfaceOp: 'append' }),
    event(1, 'user/message', {
      role: 'user',
      content: [{ type: 'text', text: 'Read notes.txt and report.' }],
      source: { kind: 'user' },
    }, { surfaceOp: 'append' }),
    event(2, 'assistant/message', {
      turn: 0,
      step: 0,
      stream: [],
      message: {
        id: 'assistant-1',
        role: 'assistant',
        content: [{ type: 'text', text: 'notes.txt says ZENITH-4471-TOKEN.' }],
        source: { kind: 'model', provider: 'test', model: 'test' },
      },
    }, { surfaceOp: 'append' }),
    event(3, 'user/message', {
      role: 'user',
      content: [{ type: 'text', text: 'Good, wait.' }],
      source: { kind: 'user' },
    }, { surfaceOp: 'append' }),
  ]
}

/** Apply the same two appends the plugin's `applyReset` performs. */
function clearContext(events) {
  const replacement = event(4, 'user/message', {
    role: 'user',
    content: [{ type: 'text', text: 'Context reset: earlier conversation was removed from the model context by the lead.' }],
    source: { kind: SOURCE_KIND, form: 'notice', summary: 'Context reset by the lead' },
  }, {
    surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 },
    sourceEventSeqs: [1, 2, 3],
  })
  const brief = event(5, 'user/message', {
    role: 'user',
    content: [{ type: 'text', text: 'You are reviewer. The lead will send its next instruction.' }],
    source: { kind: SOURCE_KIND, form: 'instructions' },
  }, { surfaceOp: 'append' })
  return { events: [...events, replacement, brief], replacement, brief }
}

test('the real surface fold accepts the reset replacement and keeps the log', () => {
  const seeded = seededEvents()
  const before = foldSurface(seeded)
  assert.deepEqual(before.nodes, [0, 1, 2, 3])
  assert.deepEqual(before.nodes.map(seq => deriveEventMessage(seeded[seq])?.role), ['system', 'user', 'assistant', 'user'])

  const { events, replacement, brief } = clearContext(seeded)
  const after = foldSurface(events)

  // The replacement swallowed every node after the system head.
  assert.deepEqual(after.nodes, [0, replacement.seq, brief.seq])
  assert.equal(after.replacements.length, 1)
  assert.deepEqual(after.replacements[0].shadowedSeqs, [1, 2, 3])

  // Nothing was deleted from the append-only log: the earlier rows remain.
  assert.equal(events.length, 6)
  assert.equal(events.filter(item => item.type === 'assistant/message').length, 1)

  // The derived model history is the system prompt plus the reset marker and brief.
  const messages = after.nodes.map(seq => deriveEventMessage(events[seq])).filter(Boolean)
  assert.equal(messages.length, 3)
  assert.equal(messages[0].role, 'system')
  assert.match(messages[0].content[0].text, /You are reviewer/)
  assert.match(messages[1].content[0].text, /Context reset/)
  assert.match(messages[2].content[0].text, /The lead will send its next instruction/)
  assert.ok(!messages.some(message => message.content.some(block => block.type === 'text' && block.text.includes('ZENITH-4471-TOKEN'))))
})

test('a replay of the same log folds to the same surface', () => {
  const { events, replacement, brief } = clearContext(seededEvents())
  const first = foldSurface(events)
  const second = foldSurface(events)
  assert.deepEqual(first.nodes, [0, replacement.seq, brief.seq])
  assert.deepEqual(second.nodes, first.nodes)
  assert.deepEqual(first.replacements[0].shadowedSeqs, [1, 2, 3])
})

test('a replacement that does not cite every shadowed node is refused', () => {
  const seeded = seededEvents()
  const { replacement } = clearContext(seeded)
  assert.throws(
    () => foldSurface([...seeded, { ...replacement, sourceEventSeqs: [1] }]),
    /must include every shadowed surface node/,
  )
})

test('the system head cannot be replaced by a user message', () => {
  const seeded = seededEvents()
  const { replacement } = clearContext(seeded)
  assert.throws(
    () => foldSurface([...seeded, {
      ...replacement,
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 3 },
      sourceEventSeqs: [0, 1, 2, 3],
    }]),
    /node 0 holds the system prompt/,
  )
})
