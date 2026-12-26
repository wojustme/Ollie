// Exercise the actual embedded overlay against a small Cordis host. No CLI,
// shell, user home or model is needed, including for the sandbox probe.
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { readFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { resolve } from 'node:path'

const [install, shell, acp] = JSON.parse(readFileSync(process.argv[2], 'utf8'))
assert.equal(shell.id, 'bash-sandbox')
assert.equal(shell.isolate.sandbox, install.insert[0].isolate.sandbox)
assert.ok(acp.inject.includes('ollieGate'))
let probeOk = true
childProcess.spawnSync = (bin, args) => {
  assert.ok((bin === '/usr/bin/sandbox-exec' && args[1].includes('(deny network*)'))
    || (bin === 'bwrap' && args[0] === '--unshare-net'))
  return { status: probeOk ? 0 : 1 }
}
syncBuiltinESMExports()
const { apply } = await import(install.insert[0].name)
class SandboxBashExecutor {}
const agent = { session: { preset: 'danger-full-access' } }
const preset = process.env.DSH_PERMISSION_MODE
const native = {
  confine: async command => ({
    enforcement: 'full',
    argv: [...(process.platform === 'darwin'
      ? ['sandbox-exec', '-p', '(version 1)'] : ['bwrap', '--ro-bind', '/', '/']), '--', ...command],
  }),
}
async function setup() {
  const hooks = {}
  let ready
  const ctx = {
    provide(key, service) { this[key] = service },
    inject(_services, callback) { ready = callback(this) },
    on(key, callback) { hooks[key] = callback },
    root: { get: () => native },
    get(key) {
      if (key !== 'loader') return this[key]
      return { entries: () => [{ options: shell, ctx: this, moduleNamespace: { SandboxBashExecutor } }] }
    },
    sandboxPolicy: { defaultMode: preset, resolve: () => ({ mode: preset, workspaceRoot: process.cwd() }) },
    shell: Object.assign(new SandboxBashExecutor(), { sandboxMode: preset }),
    workingDirectory: { ensure: () => process.cwd() },
    fs: { sandboxMode: preset, resolve: path => ({ targetKey: resolve(path) }) },
    permissionPresets: {
      resolve: sandbox => ({ sandbox, approval: 'ask' }),
      current: session => session.preset,
      set: (session, value) => { session.preset = value },
    },
  }
  apply(ctx)
  await ready
  assert.ok(ctx.ollieGate.ready)
  hooks['agent/created']({ agent })
  assert.equal(agent.session.preset, preset)
  return async (name, args = {}, kind = 'allow') =>
    (await hooks['tools/pre-execute']({ name, arguments: args, agent }, async () => ({ kind }))).kind
}

const decide = await setup()
const automatic = process.env.OLLIE_EXECUTION_MODE === 'auto' && ['darwin', 'linux'].includes(process.platform)
assert.equal(await decide('bash'), automatic ? 'allow' : 'ask')
assert.equal(await decide('bash', { workdir: '..' }), 'ask')
assert.equal(await decide('bash', {}, 'deny'), 'deny')
assert.equal(await decide('pwsh'), 'ask')
assert.equal(await decide('edit', { file_path: 'local' }), 'allow')
assert.equal(await decide('read', { file_path: '../outside' }), 'ask')
assert.equal(await decide('web_fetch'), 'ask')
assert.equal(await decide('web_search'), 'ask')
agent.session.preset = 'danger-full-access'
assert.equal(await decide('bash'), 'deny')
probeOk = false
assert.equal(await (await setup())('bash'), 'ask')
