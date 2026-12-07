import { test } from 'node:test'
import assert from 'node:assert/strict'
import { serveCommands, requestCommand } from '../dist/ipc.js'
import { workspace } from '../../../test/helpers.mjs'
import { serveInteraction, remoteForm, remoteSubagent, subagentPrompt } from '../dist/bridge.js'
const form = { message: 'Approve?', properties: { allow: { type: 'boolean', title: 'Allow' } }, required: ['allow'] }
test('private interaction bridge binds replies, declines invalid tokens and rejects malformed answers', async t => {
  const server = await serveInteraction(async () => ({ allow: true })); t.after(server.dispose)
  assert.deepEqual(await remoteForm(server.socketPath, server.token)(form, new AbortController().signal), { allow: true })
  assert.equal(await remoteForm(server.socketPath, 'wrong')(form, new AbortController().signal), undefined)
  const invalid = await serveInteraction(async () => ({ allow: 'yes' })); t.after(invalid.dispose)
  assert.equal(await remoteForm(invalid.socketPath, invalid.token)(form, new AbortController().signal), undefined)
})
test('disconnect cancels dialog and a late answer cannot grant permission', async t => {
  let entered, cancelled
  const ready = new Promise(resolve => { entered = resolve }), aborted = new Promise(resolve => { cancelled = resolve })
  const server = await serveInteraction(async (_form, signal) => { entered(); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); cancelled(); return { allow: true } })
  t.after(server.dispose)
  const abort = new AbortController()
  const request = remoteForm(server.socketPath, server.token)(form, abort.signal)
  const rejected = assert.rejects(request, /cancelled/)
  await ready; abort.abort(); await rejected; await aborted
})

test('the bridge carries program subagent calls with their system prompt, failures and cancellation', async t => {
  const query = { instruction: 'Upright?', show: [{ name: 'count', text: '3' }, { name: 'wrist', image: { path: '/tmp/shot.png', mime: 'image/png' } }], model: 'fake/test' }
  const seen = []
  const server = await serveInteraction(async () => undefined, async (request, signal) => {
    seen.push(request)
    if (request.instruction === 'fail') throw new Error('model overloaded')
    if (request.instruction === 'wait') await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    return { text: 'yes', model: 'fake/test' }
  })
  t.after(server.dispose)
  const ask = remoteSubagent(server.socketPath, server.token, 'SYSTEM')
  assert.deepEqual(await ask(query, new AbortController().signal), { text: 'yes', model: 'fake/test' })
  assert.deepEqual(seen[0], { ...query, system: 'SYSTEM' })
  assert.deepEqual(subagentPrompt(query), { text: 'Upright?\n\ncount: 3\nwrist: image 1', images: [{ path: '/tmp/shot.png', mime: 'image/png' }] })
  await assert.rejects(ask({ instruction: 'fail', show: [] }, new AbortController().signal), /model overloaded/)
  await assert.rejects(remoteSubagent(server.socketPath, 'wrong', 'SYSTEM')(query, new AbortController().signal), /no subagent reply/)
  const abort = new AbortController()
  const waiting = assert.rejects(ask({ instruction: 'wait', show: [] }, abort.signal), /cancelled/)
  while (seen.length < 3) await new Promise(resolve => setTimeout(resolve, 5))
  abort.abort(); await waiting
  // A host that serves dialogs only answers that it runs no subagents.
  const dialogs = await serveInteraction(async () => undefined); t.after(dialogs.dispose)
  await assert.rejects(remoteSubagent(dialogs.socketPath, dialogs.token, 'SYSTEM')(query, new AbortController().signal), /runs no subagents/)
})

test('a duplicate control instance cannot remove another live instance socket', async t => {
  const directory = await workspace(t)
  const server = await serveCommands(directory, async () => ({ state: 'inactive' })); t.after(() => server.dispose())
  await assert.rejects(serveCommands(directory, async () => ({}), server.endpoint.instance), { code: 'EADDRINUSE' })
  assert.deepEqual(await requestCommand(server.endpoint, { method: 'execute', command: 'status', args: '', directory }, {
    signal: new AbortController().signal, confirm: async () => false,
  }), { state: 'inactive' })
})
