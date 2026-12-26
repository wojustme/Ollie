// Loaded by the built-in DSH ACP profile only. The patch isolates "sandbox"
// for this plugin and bash-sandbox. Other consumers keep DSH's provider.
import { spawnSync } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, relative, sep } from 'node:path'

export const name = 'ollie-permissions'
export const inject = ['sandboxPolicy']

function inside(root, target) {
  if (!isAbsolute(target)) return false
  const path = relative(root, target)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

async function workspaceTarget(ctx, exec, root) {
  const { agent, signal, name, arguments: args } = exec
  try {
    if (name === 'bash') {
      // A resumed session can have a different write root, or a plugin may
      // have granted extra directories. Don't silently inherit those grants.
      const policy = ctx.sandboxPolicy.resolve({ session: agent?.session })
      if (policy.mode !== 'workspace-write' || policy.additionalWritableRoots?.length
          || !inside(root, await realpath(policy.workspaceRoot))) return false
    }
    const cwd = agent ? await ctx.workingDirectory.ensure(agent, signal) : process.cwd()
    if (name === 'grep' || name === 'glob' || name === 'bash') {
      // These tools pass a literal path to the OS, without tilde expansion.
      // Don't normalize '..' before following a symlink in the preceding segment.
      const path = (name === 'bash' ? args.workdir : args.path) ?? '.'
      return inside(root, await realpath(isAbsolute(path) ? path : cwd + sep + path))
    }
    // Use DSH's canonical target key, including its expansion of ~/ and
    // resolution of the closest existing ancestor for new files.
    const path = name === 'working_directory' ? args.cd ?? '.' : args.file_path
    const target = await ctx.fs.resolve(path, { cwd, signal })
    return inside(root, target.targetKey)
  } catch {
    return false
  }
}

// Keep all of DSH's runner diagnostics and file-write policy. Only known
// local runner layouts can run without an individual shell approval.
function restrict(prepared, root) {
  const { argv } = prepared
  if (prepared.enforcement === 'full' && process.platform === 'darwin'
      && argv[0] === 'sandbox-exec' && argv[1] === '-p' && argv[3] === '--') {
    const protectedPaths = ['/Users', '/Volumes', '/home', '/private/tmp', '/private/var/folders', homedir()]
    const subpath = path => '(subpath ' + JSON.stringify(path) + ')'
    // Hide other users' data and credentials while leaving system libraries
    // readable. ENOENT lets tools such as git skip unavailable user configs.
    const profile = argv[2] + ' (deny network*)'
      + ' (deny file-read-data (with errno ENOENT) (require-all (require-any '
      + protectedPaths.map(subpath).join(' ') + ') (require-not ' + subpath(root) + ')))'
    return { ...prepared, argv: ['/usr/bin/sandbox-exec', '-p', profile, ...argv.slice(3)] }
  }
  if (prepared.enforcement === 'full' && process.platform === 'linux'
      && argv[0] === 'bwrap' && argv[1] === '--ro-bind' && argv.includes('--')
      && !argv.includes('--share-net')) {
    return { ...prepared, argv: ['bwrap', '--unshare-net', ...argv.slice(1)] }
  }
  throw new Error('Unsupported DSH shell sandbox')
}

async function canIsolate(ctx, adapter, root) {
  try {
    // Check the actual Cordis binding as well as runner support. In particular
    // Windows has a different shell, and Linux can fall back to Landlock.
    const entry = [...ctx.get('loader').entries()].find(e => e.options.id === 'bash-sandbox')
    if (entry?.ctx.get('sandbox') !== adapter
        || !(ctx.shell instanceof entry.moduleNamespace.SandboxBashExecutor)) return false
    const policy = ctx.sandboxPolicy.resolve()
    const prepared = await ctx.root.get('sandbox').confine(['/usr/bin/true'], policy)
    const { argv } = restrict(prepared, root)
    return spawnSync(argv[0], argv.slice(1), { stdio: 'ignore', timeout: 3000 }).status === 0
  } catch {
    return false
  }
}

export function apply(ctx) {
  const mode = process.env.OLLIE_EXECUTION_MODE
  const preset = process.env.DSH_PERMISSION_MODE
  const root = process.cwd()
  let isolated = false
  const adapter = {
    async confine(...args) {
      const prepared = await ctx.root.get('sandbox').confine(...args)
      // If a probed runner changes underneath us, fail this command closed.
      return isolated ? restrict(prepared, root) : prepared
    },
  }
  ctx.provide('sandbox', adapter)

  // permissionPresets depends on the shell, which needs the adapter above.
  ctx.inject(['permissionPresets', 'shell', 'fs', 'tools', 'agents', 'workingDirectory'], async scope => {
    const expected = { plan: 'read-only', supervised: 'read-only', accept_edits: 'workspace-write', auto: 'workspace-write' }
    const presets = scope.permissionPresets
    const spec = presets.resolve(preset)
    if (expected[mode] !== preset || spec.sandbox !== preset || spec.approval !== 'ask'
        || scope.fs.sandboxMode !== preset || scope.sandboxPolicy.defaultMode !== preset) {
      throw new Error('Unexpected DSH permission preset')
    }
    isolated = mode === 'auto' && await canIsolate(scope, adapter, root)
    scope.on('agent/created', ({ agent }) => {
      // A resumed session otherwise keeps its previous permission projection.
      presets.set(agent.session, preset)
      if (presets.current(agent.session) !== preset) throw new Error('DSH permission mismatch')
    })
    scope.on('tools/pre-execute', async (exec, next) => {
      const decision = await next()
      if (decision.kind !== 'allow') return decision
      if (exec.agent && presets.current(exec.agent.session) !== preset) {
        return { kind: 'deny', reason: 'DSH permissions changed outside Ollie' }
      }
      const { name, arguments: args } = exec
      const ask = { kind: 'ask', reason: name }
      if (name === 'web_fetch' || name === 'web_search') return ask
      const shell = name === 'bash' || name === 'pwsh'
      const mutation = name === 'write' || name === 'edit'
      // These four DSH tools ask natively for a strictly wider mode. Repeating
      // the standing mode is not an escalation and must still pass our checks.
      const requested = args?.sandbox_permissions
      const nativeApproval = mutation || (shell && scope.shell.sandboxMode === preset)
      if (nativeApproval && (requested === 'danger-full-access'
          || (requested === 'workspace-write' && preset === 'read-only'))) return decision
      if (shell && (!isolated || name !== 'bash')) return ask
      if (shell || mutation || ['read', 'read_image', 'grep', 'glob', 'working_directory'].includes(name)) {
        if (!await workspaceTarget(scope, exec, root)) return ask
      }
      return decision
    }, { prepend: true })
    // ACP startup requires this service so a missing or invalid plugin fails closed.
    scope.provide('ollieGate', { ready: true })
  })
}
