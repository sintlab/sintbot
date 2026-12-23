'use strict'

// `sintbot service install|status|start|stop|restart|uninstall` on Windows. The
// background service is this user's scheduled task: it starts at logon,
// without a window, as the person (their executor logins, proxy and home),
// and starts the service again whenever it exits. The console upgrade,
// restart and seal work on it as they do on the macOS job. On macOS the same
// command is src/macservice.js (the desktop app runs its own job).

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { parseArgs } = require('node:util')

const USAGE = 'Usage: sintbot service install|status|start|stop|restart|uninstall [--config <path>] [--data-dir <path>] [--dry-run]'

// schtasks words its errors in the system language (and a Chinese console's
// GBK output does not survive utf8 decoding), so a refused /Create is known by
// "Access is denied", 拒绝访问 or 0x80070005, or else by asking whether this
// terminal is elevated at all.
const ACCESS_DENIED = /access is denied|拒绝访问|0x80070005/i
const ELEVATE_HINT = 'Creating the scheduled task failed, most likely because this terminal is not running as administrator. '
  + 'On the built-in Administrator account with Admin Approval Mode on, a terminal that is not elevated cannot create scheduled tasks. '
  + 'Right-click the terminal, choose "Run as administrator", then run sintbot service install again.\n'

// `net session` exits 0 only in an elevated session, whatever the system
// language. → true / false, or null when net itself could not run.
function elevated({ runCommand, env = process.env } = {}) {
  const win = require('./winservice')
  try {
    const r = (runCommand || win.run)(win.systemExe('net.exe', env), ['session'])
    if (r.ok) return true
    return Number.isInteger(r.code) && r.code !== 0 ? false : null
  } catch { return null }
}

// Directories on PATH that hold Claude Code or Codex: kept first in the service PATH.
function executorDirs(pathEnv, exists = fs.existsSync) {
  const out = []
  for (const dir of String(pathEnv || '').split(';').filter(Boolean)) {
    if (out.includes(dir)) continue
    if (['claude.exe', 'claude.cmd', 'codex.exe', 'codex.cmd'].some(name => exists(path.win32.join(dir, name)))) out.push(dir)
  }
  return out
}

// What an already registered service was started with: `service install` with
// no paths of its own (the installer run again, an upgrade by hand) keeps them,
// so a service set up with its own config or data folder is not moved to the default.
function registeredPaths(file, read = fs.readFileSync) {
  try {
    const args = JSON.parse(read(file, 'utf8')).ProgramArguments
    if (!Array.isArray(args)) return {}
    const after = flag => { const i = args.indexOf(flag); return i > 0 && typeof args[i + 1] === 'string' && path.win32.isAbsolute(args[i + 1]) ? args[i + 1] : null }
    return { config: after('--config'), dataDir: after('--data-dir') }
  } catch { return {} }
}

function consolePort(configPath) {
  try { return Number(JSON.parse(fs.readFileSync(configPath, 'utf8')).ui?.port) || 4600 } catch { return 4600 }
}

async function runServiceCommand(argv, { entry, platform = process.platform, home = os.homedir(), env = process.env,
  execPath = process.execPath, svc = require('./service'), out = text => process.stdout.write(text),
  pause = ms => new Promise(resolve => setTimeout(resolve, ms)), options = {} } = {}) {
  if (platform !== 'win32') throw new Error('sintbot service is for Windows; on macOS the desktop app runs the background service')
  const [action = 'status', ...rest] = argv
  if (action === '--help' || action === '-h' || action === 'help') { out(USAGE + '\n'); return 0 }
  const { values } = parseArgs({ args: rest, allowPositionals: false, options: {
    config: { type: 'string' }, 'data-dir': { type: 'string' }, 'dry-run': { type: 'boolean' } } })
  const show = st => (st.running ? `running (pid ${st.pid})` : st.loaded ? 'installed, not running'
    : st.installed ? 'defined, task not registered' : 'not installed')

  if (action === 'install') {
    if (typeof entry !== 'string' || !path.isAbsolute(entry)) throw new Error('The service entry must be an absolute path')
    const kept = values.config || values['data-dir'] ? {} : registeredPaths(svc.unitPath('win32', home))
    const dataDir = values['data-dir'] ? path.resolve(values['data-dir']) : kept.dataDir || null
    const configPath = values.config ? path.resolve(values.config) : kept.config || (dataDir ? path.join(dataDir, 'config.json') : null)
    if (kept.config || kept.dataDir) out(`Keeping this service's own folders: ${[kept.config, kept.dataDir].filter(Boolean).join(', ')}\n`)
    const node = svc.stableNodeBin({ execPath })
    const spec = svc.serviceSpec({ nodeBin: node.bin, sbotBin: entry, configPath, home,
      pathEnv: svc.buildPath([path.win32.dirname(node.bin), ...executorDirs(env.PATH)], env.PATH, ';') })
    if (dataDir) {
      spec.args.push('--data-dir', dataDir)
      spec.logDir = path.join(dataDir, 'logs')
      spec.outLog = path.join(spec.logDir, 'out.log')
      spec.errLog = path.join(spec.logDir, 'err.log')
    }
    if (node.warn) out(`Note: Node.js runs from a versioned path (${node.bin}); after changing Node.js versions, run sintbot service install again.\n`)
    if (values['dry-run']) {
      out(`# ${svc.unitPath('win32', home)}\n${svc.render('win32', spec)}`)
      return 0
    }
    const result = svc.install(spec, { platform, home, ...options })
    for (const step of result.steps) out(`${step.ok ? 'ok ' : 'failed '} ${step.cmd}${step.ok || !step.err ? '' : `: ${step.err.split('\n')[0]}`}\n`)
    if (result.steps.some(step => !step.ok)) {
      const create = result.steps.find(step => !step.ok && /^schtasks \/Create\b/.test(step.cmd))
      if (create && platform === 'win32' && (ACCESS_DENIED.test(create.err || '') || elevated({ runCommand: options.runCommand, env }) === false)) out(ELEVATE_HINT)
      return 1
    }
    await pause(1500)
    const st = svc.status({ platform, home, ...options })
    const config = configPath || path.join(home, '.sbot', 'config.json')
    out(`Background service: ${show(st)}\nDefinition: ${result.file}\nLog: ${spec.errLog}\n`)
    out(fs.existsSync(config)
      ? `Console: http://127.0.0.1:${consolePort(config)}/\n`
      : `Open http://127.0.0.1:4600/ to finish setup.\n`)
    return 0
  }
  if (action === 'status') {
    const st = svc.status({ platform, home, ...options })
    out(`Background service: ${show(st)}\n`)
    return st.running ? 0 : st.installed || st.loaded ? 3 : 4
  }
  if (action === 'restart') {
    const r = svc.restart({ platform, home, ...options })
    out(r.ok ? 'Background service restarted.\n' : `Restart failed: ${r.err || 'unknown error'}\n`)
    return r.ok ? 0 : 1
  }
  if (action === 'stop') {
    const r = svc.stop({ platform, home, ...options })
    out(r.ok ? (r.wasRunning ? 'Background service stopped. It stays stopped, also after you sign in again, until: sintbot service start\n'
      : 'The background service was not running. It stays stopped, also after you sign in again, until: sintbot service start\n') : `Stop failed: ${r.err || 'unknown error'}\n`)
    return r.ok ? 0 : 1
  }
  if (action === 'start') {
    const r = svc.start({ platform, home, ...options })
    out(r.ok ? (r.already ? 'The background service is already running.\n' : 'Background service started.\n')
      : r.missing ? 'No background service is installed. Register it with: sintbot service install\n'
        : `Start failed: ${r.err || 'unknown error'}\n`)
    return r.ok ? 0 : r.missing ? 4 : 1
  }
  if (action === 'uninstall') {
    const r = svc.uninstall({ platform, home, ...options })
    const failed = r.steps.filter(step => !step.ok)
    out(r.removed ? 'Background service stopped and removed. Settings, history and logs are kept.\n'
      : 'No background service was installed.\n')
    for (const step of failed) out(`failed ${step.cmd}: ${String(step.err).split('\n')[0]}\n`)
    return failed.length ? 1 : 0
  }
  throw new Error(USAGE)
}

module.exports = { runServiceCommand, executorDirs, registeredPaths, USAGE }
