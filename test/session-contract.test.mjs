/**
 * Integration test against the real `@deepseek-ai/dsh-session` surface fold.
 *
 * The unit tests use fake Sessions; this file proves that the two events this
 * plugin appends — the `replace` marker and the appended brief — are accepted by
 * the shipped Session surface contract, and that the earlier events stay in the
 * append-only log while the derived model history loses them.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Session } from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session/surface'
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm/message'

const SOURCE_KIND = 'subagent-context-reset'

/** Build a detached Session with a system head and two earlier user messages. */
function seededSession() {
  const session = Session.create('session-under-test')
  session.append('system/message', { message: createSystemMessage('You are reviewer, a teammate.') }, { surfaceOp: 'append' })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Read notes.txt and report.' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 0,
    step: 0,
    message: {
      id: 'assistant-1',
      role: 'assistant',
      content: [{ type: 'text', text: 'notes.txt says 42.' }],
      source: { kind: 'model', provider: 'test', model: 'test' },
    },
    stream: [],
  }, { surfaceOp: 'append' })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Good, wait.' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  return session
}

/** Apply the same two appends the plugin's `applyReset` performs. */
function clearContext(session) {
  const nodes = session.surface.nodes
  const shadowedSeqs = nodes.slice(1)
  const replacement = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Context reset: earlier conversation was removed from the model context by the lead.' }],
    source: { kind: SOURCE_KIND, form: 'notice', summary: 'Context reset by the lead' },
  }), {
    surfaceOp: { op: 'replace', startSeq: nodes[1], endSeq: nodes[nodes.length - 1] },
    sourceEventSeqs: shadowedSeqs,
  })
  const brief = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'You are reviewer. Project directory: /work/project. Wait for the lead.' }],
    source: { kind: SOURCE_KIND, form: 'instructions' },
  }), { surfaceOp: 'append' })
  return { replacement, brief, shadowedSeqs }
}

test('the real Session surface accepts the reset replacement and keeps the log', () => {
  const session = seededSession()
  const before = session.snapshotEvents().length
  assert.equal(session.surface.nodes.length, 4)
  const { replacement, brief, shadowedSeqs } = clearContext(session)

  // The replacement swallowed every node after the system head.
  assert.deepEqual(shadowedSeqs, [1, 2, 3])
  assert.deepEqual(session.surface.nodes, [0, replacement.seq, brief.seq])
  assert.equal(session.surface.replaceGeneration, 1)

  // Nothing was deleted from the append-only log: the earlier rows remain.
  assert.equal(session.snapshotEvents().length, before + 2)
  const types = session.snapshotEvents().map(event => event.type)
  assert.deepEqual(types, [
    'system/message', 'user/message', 'assistant/message', 'user/message', 'user/message', 'user/message',
  ])

  // The derived model history is the system prompt plus the reset marker and brief.
  const messages = session.deriveMessages()
  assert.equal(messages.length, 3)
  assert.equal(messages[0].role, 'system')
  assert.match(messages[0].content[0].text, /You are reviewer/)
  assert.match(messages[1].content[0].text, /Context reset/)
  assert.match(messages[2].content[0].text, /Project directory: \/work\/project/)
  assert.ok(!messages.some(message => message.content.some(block => block.type === 'text' && block.text.includes('notes.txt'))))
})

test('a replay of the same log folds to the same surface', () => {
  const session = seededSession()
  const { replacement, brief } = clearContext(session)
  const folded = foldSurface(session.snapshotEvents())
  assert.deepEqual(folded.nodes, [0, replacement.seq, brief.seq])
  assert.equal(folded.replacements.length, 1)
  assert.deepEqual(folded.replacements[0].shadowedSeqs, [1, 2, 3])
})

test('a replacement that does not cite every shadowed node is refused', () => {
  const session = seededSession()
  const nodes = session.surface.nodes
  assert.throws(
    () => session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'nope' }],
      source: { kind: SOURCE_KIND },
    }), {
      surfaceOp: { op: 'replace', startSeq: nodes[1], endSeq: nodes[nodes.length - 1] },
      sourceEventSeqs: [nodes[1]],
    }),
    /must include every shadowed surface node/,
  )
})

test('the system head cannot be replaced by a user message', () => {
  const session = seededSession()
  const nodes = session.surface.nodes
  assert.throws(
    () => session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'nope' }],
      source: { kind: SOURCE_KIND },
    }), {
      surfaceOp: { op: 'replace', startSeq: nodes[0], endSeq: nodes[nodes.length - 1] },
      sourceEventSeqs: [...nodes],
    }),
    /node 0 holds the system prompt/,
  )
})
