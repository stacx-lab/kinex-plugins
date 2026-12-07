import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { stat, readFile, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { isolate, fakeProvider, workspace, kinexPython } from '../../../test/helpers.mjs'
const isolation = await isolate(); after(isolation.cleanup)
const { createAgentSession, createMcpExtension, DefaultResourceLoader, SessionManager } = await import('@earendil-works/pi-coding-agent')
const { default: kinex } = await import('../dist/index.js')
const { endpoints, requestCommand } = await import('@kinex/mcp/control')
const { createKinexRuntime } = await import('@kinex/core')

async function piSession(t, permissionMode) {
  const cwd = await workspace(t), fake = await fakeProvider(t, isolation.root)
  const agentDir = path.join(isolation.root, 'config/agent')
  // Deterministic permission extension using the same tool_call gate as pi-automode.
  const gate = { enabled: true, allow: true, calls: [] }
  const permissionExtension = pi => pi.on('tool_call', event => {
    if (!gate.enabled || event.toolName !== 'mcp__kinex__kinex_call') return
    gate.calls.push(structuredClone(event.input))
    if (!gate.allow) return { block: true, reason: 'Blocked by Pi permission gate' }
  })
  const loader = new DefaultResourceLoader({ cwd, agentDir, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [createMcpExtension(), { name: 'kinex-test', factory: kinex }, { name: 'permission-test', factory: permissionExtension }] })
  await loader.reload()
  const { session, extensionsResult } = await createAgentSession({ cwd, agentDir, resourceLoader: loader, sessionManager: SessionManager.inMemory() })
  assert.deepEqual(extensionsResult.errors, [])
  if (permissionMode) session.extensionRunner.setFlagValue('kinex-permission-mode', permissionMode)
  const ui = { questions: 0, answer: 'Yes' }, errors = []
  await session.bindExtensions({ mode: 'interactive', uiContext: {
    notify() {}, setStatus() {}, select: async () => { ui.questions++; return ui.answer }, input: async () => 'answer',
  }, onError: error => errors.push(error.error) })
  t.after(async () => { await session.abort(); await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose() })
  for (let i = 0; i < 200 && !session.getAllTools().some(tool => tool.name === 'mcp__kinex__kinex_status'); i++) await delay(25)
  assert.ok(session.getAllTools().some(tool => tool.name === 'mcp__kinex__kinex_status'), JSON.stringify(errors))
  const endpoint = (await endpoints(cwd))[0]
  const control = command => requestCommand(endpoint, { method: 'execute', directory: cwd, command, args: '' }, { signal: new AbortController().signal, confirm: async () => false })
  const status = async () => JSON.parse((await control('status')).text)
  const call = async (tool, args = {}) => {
    fake.steps.push({ tool, args }, { text: 'DONE' })
    await session.prompt(tool === 'mcp__kinex__kinex_start' ? 'Start Kinex' : 'Run the requested Kinex operation.')
  }
  return { cwd, fake, session, gate, ui, errors, status, call }
}

test('real Pi starts inactive with host permissions and retains explicit Kinex dialogs', { timeout: 45000 }, async t => {
  const f = await piSession(t)
  assert.equal((await f.status()).state, 'inactive')
  assert.equal((await f.status()).permissionMode, 'host')
  await assert.rejects(stat(path.join(f.cwd, '.kinex')), { code: 'ENOENT' })
  await f.session.prompt('/kinex-start')
  assert.equal((await f.status()).state, 'active')
  assert.equal(f.fake.requests.length, 0)
  await f.session.prompt('/kinex-end')
  assert.equal((await f.status()).state, 'inactive')
  await f.call('mcp__kinex__kinex_start')
  assert.equal(f.ui.questions, 0)
  assert.equal((await f.status()).state, 'active')
  await f.session.prompt('/kinex-end')
  await writeFile(path.join(f.cwd, 'kinex.json'), JSON.stringify({ permission: { runtime_start: 'ask' } }))
  await f.call('mcp__kinex__kinex_start')
  assert.equal(f.ui.questions, 1)
  assert.equal((await f.status()).state, 'active')
  assert.equal(f.errors.length, 0, JSON.stringify(f.errors))
  await f.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
  assert.equal((await endpoints(f.cwd)).length, 0)
})

test('Pi permission hooks see complete exec input and can approve or block without a second Kinex prompt', { timeout: 45000 }, async t => {
  const f = await piSession(t)
  await f.call('mcp__kinex__kinex_start')
  const input = { name: 'exec', arguments: { python: 'with open("executed", "a") as file: file.write("x")' } }
  const exec = () => f.call('mcp__kinex__kinex_call', input)
  const marker = path.join(f.cwd, 'executed')
  f.gate.allow = false
  await exec()
  await assert.rejects(stat(marker), { code: 'ENOENT' })
  await assert.rejects(stat(path.join(f.cwd, '.kinex/python')), { code: 'ENOENT' })
  assert.deepEqual(f.gate.calls[0], input)
  const runtime = createKinexRuntime({ directory: f.cwd }); await kinexPython(runtime); await runtime.dispose()
  f.gate.allow = true
  await exec(); await exec()
  assert.equal(await readFile(marker, 'utf8'), 'xx')
  assert.equal(f.ui.questions, 0)
  f.gate.allow = false
  await exec()
  assert.equal(await readFile(marker, 'utf8'), 'xx')
  f.gate.enabled = false // Native Pi allows calls when no permission extension blocks them.
  await exec()
  assert.equal(await readFile(marker, 'utf8'), 'xxx')
  assert.equal(f.ui.questions, 0)
  await writeFile(path.join(f.cwd, 'kinex.json'), JSON.stringify({ permission: { python_tool: 'deny' } }))
  await exec()
  assert.equal(await readFile(marker, 'utf8'), 'xxx')
  assert.equal(f.ui.questions, 0)
  assert.deepEqual(f.errors, [])
})

test('Pi can opt back into Kinex-managed permissions', { timeout: 45000 }, async t => {
  const f = await piSession(t, 'kinex')
  assert.equal((await f.status()).permissionMode, 'kinex')
  await f.call('mcp__kinex__kinex_start')
  assert.equal(f.ui.questions, 1)
  f.ui.answer = 'No'
  await f.call('mcp__kinex__kinex_call', { name: 'exec', arguments: { python: 'open("executed", "w").close()' } })
  assert.equal(f.ui.questions, 2)
  await assert.rejects(stat(path.join(f.cwd, 'executed')), { code: 'ENOENT' })
})

test('Pi answers program subagents with its own models, without tools or session history', { timeout: 45000 }, async t => {
  const f = await piSession(t)
  await f.session.prompt('/kinex-start')
  const runtime = createKinexRuntime({ directory: f.cwd }); await kinexPython(runtime); await runtime.dispose()
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
  await writeFile(path.join(f.cwd, 'shot.png'), Buffer.from(png, 'base64'))
  const python = model => `import asyncio, pathlib, kinex
from kinex import finish
async def main():
    try:
        finish({"reply": await kinex.subagent("Is the mug upright? Answer yes or no.", show={"count": 3, "wrist": pathlib.Path("shot.png")}, model=${model})})
    except kinex.RPCError as error:
        finish({"code": error.code, "error": str(error)})
asyncio.run(main())
`
  const exec = model => ({ tool: 'mcp__kinex__kinex_call', args: { name: 'exec', arguments: { python: python(model) } } })
  // The model's turn, the program's judgment, then the turn that reads the program's result.
  f.fake.steps.push(exec('None'), { text: 'yes' }, { text: 'DONE' })
  await f.session.prompt('Run the requested Kinex operation.')
  assert.equal(f.fake.requests.length, 3)
  const [turn, judgment, result] = f.fake.requests
  assert.ok(turn.tools.length > 0)
  assert.ok(!judgment.tools?.length)
  assert.equal(judgment.messages.length, 2)
  assert.match(JSON.stringify(judgment.messages[0]), /automated robot program/)
  assert.match(JSON.stringify(judgment.messages[1]), /Is the mug upright\? Answer yes or no\.\\n\\ncount: 3\\nwrist: image 1/)
  assert.ok(JSON.stringify(judgment.messages[1]).includes(png))
  assert.match(JSON.stringify(result.messages), /subagent fake\/test \([\d.]+ s\): yes/)
  assert.match(JSON.stringify(result.messages), /kinex\.subagent is answered by a model this host runs/)
  // A named model must be one Pi knows; the refusal is the program's to handle.
  f.fake.steps.push(exec('"fake/missing"'), { text: 'DONE' })
  await f.session.prompt('Run the requested Kinex operation.')
  assert.equal(f.fake.requests.length, 5)
  assert.match(JSON.stringify(f.fake.requests.at(-1).messages), /subagent_failed[\s\S]*Pi has no model fake\/missing/)
  assert.deepEqual(f.errors, [])
})
