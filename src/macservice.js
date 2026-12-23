'use strict'

// `sintbot service install|status|start|stop|restart|uninstall` on macOS. The
// background service is a launchd job of this account in the shape the
// desktop app writes and the console upgrade reads: `[node, entry, "start",
// "--ui", "--no-open", …]` in ~/Library/LaunchAgents/com.sintbot.daemon.plist,
// started at login and again whenever it exits. The terminal installer
// registers it. A SintBot service set up another way (the desktop app, a job
// written by hand) is left as it is and no second one is added: one chat app
// is served by one connection, and two services would share a data folder.
// A stop sets the job file aside (as the desktop app does with its own) rather
// than disabling the label in launchd: a disabled label would keep any later
// job of that name from loading, the desktop app's included.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const net = require('node:net')
const { parseArgs } = require('node:util')
const svc = require('./service')

const LABEL = 'com.sintbot.daemon'
const DEFAULT_PORT = 4600
// The desktop app marks the job it writes; this command marks its own.
const DESKTOP_MARKER = 'SINTBOT_DESKTOP'
const MARKER = 'SINTBOT_TERMINAL_SERVICE'
const USAGE = 'Usage: sintbot service install|status|start|stop|restart|uninstall [--data-dir <path>] [--ui-port <port>] [--open] [--dry-run]'
const LABEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

const isEntry = file => typeof file === 'string' && file.endsWith('/sintbot/bin/sintbot-v2.js')
const argAfter = (args, flag) => { const i = args.indexOf(flag); return i > 0 && typeof args[i + 1] === 'string' ? args[i + 1] : null }

function readJob(file, read) {
  if (!fs.existsSync(file)) return null
  try {
    const spec = read(file)
    const args = spec?.ProgramArguments
    if (!Array.isArray(args) || !isEntry(args[1]) || args[2] !== 'start') return null
    const env = spec.EnvironmentVariables || {}
    return { file, label: spec.Label, args, desktop: env[DESKTOP_MARKER] === '1', mine: env[MARKER] === '1' }
  } catch { return null }
}

// The SintBot services this account's launchd starts at login.
function sintbotJobs(home, read) {
  const dir = path.join(home, 'Library', 'LaunchAgents')
  let names = []
  try { names = fs.readdirSync(dir).filter(name => name.endsWith('.plist')).sort() } catch {}
  return names.map(name => readJob(path.join(dir, name), read)).filter(Boolean)
}

// Directories on PATH that hold Claude Code or Codex: first in the service PATH,
// as launchd's own PATH has neither.
function executorDirs(pathEnv, exists = fs.existsSync) {
  const out = []
  for (const dir of String(pathEnv || '').split(':').filter(Boolean)) {
    if (!out.includes(dir) && ['claude', 'codex'].some(name => exists(path.join(dir, name)))) out.push(dir)
  }
  return out
}

function versionOf(entry) {
  try { return JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(entry)), 'package.json'), 'utf8')).version || '' } catch { return '' }
}

function plistXml(job) {
  const esc = svc.xmlEsc
  const strings = list => list.map(value => `    <string>${esc(value)}</string>`).join('\n')
  const env = Object.entries(job.env).map(([key, value]) => `    <key>${esc(key)}</key><string>${esc(value)}</string>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${esc(job.label)}</string>
  <key>ProgramArguments</key>
  <array>
${strings(job.args)}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>WorkingDirectory</key><string>${esc(job.home)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${esc(job.log)}</string>
  <key>StandardErrorPath</key><string>${esc(job.log)}</string>
</dict>
</plist>
`
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, text, { mode: 0o600 })
  fs.renameSync(tmp, file)
}

function stateDirOf(args, home) {
  const config = argAfter(args, '--config')
  return argAfter(args, '--data-dir') || (config ? path.dirname(config) : path.join(home, '.sbot'))
}

function consolePort(args, home) {
  const flag = Number(argAfter(args, '--ui-port'))
  if (Number.isSafeInteger(flag) && flag > 0) return flag
  const config = argAfter(args, '--config') || path.join(stateDirOf(args, home), 'config.json')
  try { return Number(JSON.parse(fs.readFileSync(config, 'utf8')).ui?.port) || DEFAULT_PORT } catch { return DEFAULT_PORT }
}

// The process holding the data folder's writer lock, when it is alive (a
// SintBot started in a terminal, for one).
function lockHolder(stateDir) {
  try {
    const pid = Number(fs.readFileSync(path.join(stateDir, 'daemon.lock'), 'utf8').trim())
    if (!Number.isSafeInteger(pid) || pid <= 0) return null
    try { process.kill(pid, 0); return pid } catch (error) { return error.code === 'EPERM' ? pid : null }
  } catch { return null }
}

function portInUse(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port })
    const done = used => { socket.destroy(); resolve(used) }
    socket.setTimeout(500, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

// Waits for the page SintBot serves on the port: → 'setup', 'console', 'other'
// (another program answers there) or null (nothing yet).
async function awaitPage(url, { fetchImpl, pause, tries }) {
  let other = false
  for (let i = 0; i < tries; i++) {
    await pause(1000)
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(2000) })
      const text = await res.text()
      if (/SintBot/.test(text)) return /<title>SintBot[^<]*Connect/.test(text) ? 'setup' : 'console'
      other = true
    } catch {}
  }
  return other ? 'other' : null
}

async function runMacServiceCommand(argv, { entry, home = os.homedir(), accountHome = os.userInfo().homedir,
  env = process.env, execPath = process.execPath, out = text => process.stdout.write(text),
  read = file => require('./c2updater').readPlist(file, { exec: (bin, args, options) =>
    require('node:child_process').execFileSync(bin, args, { ...options, stdio: ['ignore', 'pipe', 'ignore'] }) }),
  runCommand = svc.run, wait, version = require('../package.json').version,
  uid = process.getuid(), fetchImpl = globalThis.fetch, pause = ms => new Promise(resolve => setTimeout(resolve, ms)),
  busy = { lockHolder, portInUse }, openUrl = url => require('./openurl').openInBrowser(url), pageTries = 40 } = {}) {
  const [action = 'status', ...rest] = argv
  if (action === '--help' || action === '-h' || action === 'help') { out(USAGE + '\n'); return 0 }
  const { values } = parseArgs({ args: rest, allowPositionals: false, options: {
    'data-dir': { type: 'string' }, 'ui-port': { type: 'string' }, open: { type: 'boolean' }, 'dry-run': { type: 'boolean' } } })
  // Another label only to try a separate service next to a real one.
  const label = env.SINTBOT_SERVICE_LABEL || LABEL
  if (!LABEL_SHAPE.test(label)) throw new Error('SINTBOT_SERVICE_LABEL is not a valid launchd label')
  const domain = `gui/${uid}`, target = `${domain}/${label}`
  const file = path.join(home, 'Library', 'LaunchAgents', `${label}.plist`)
  // Where a stop keeps the job file, out of LaunchAgents so no login starts it.
  const parkedFile = parkedJobFiles(home, label).terminal
  const launchctl = (...args) => runCommand('launchctl', args)
  const loaded = () => {
    const r = launchctl('print', target)
    if (!r.ok) return null
    const pid = Number((String(r.out).match(/^\s*pid = (\d+)/m) || [])[1]) || null
    return { pid, running: /^\s*state = running\s*$/m.test(String(r.out)) }
  }
  const inPlace = readJob(file, read)
  // The desktop app keeps its job here while it is stopped from the app.
  const appParked = label === LABEL ? readJob(parkedJobFiles(home, label).app, read) : null
  const parkedJob = readJob(parkedFile, read)
  let setAside = parkedJob?.mine && parkedJob.label === label
  // Once the desktop app has its own job under this name (running, or set
  // aside by a stop in the app), a file this command set aside is stale.
  if (setAside && (inPlace?.desktop || appParked?.desktop)) {
    if (action !== 'status' && !values['dry-run']) fs.rmSync(parkedFile, { force: true })
    setAside = false
  }
  // Set aside and not back in LaunchAgents: stopped by this command.
  const parked = setAside && !fs.existsSync(file) ? parkedJob : null
  const own = inPlace || parked
  if (action !== 'install' && !own && appParked?.desktop) {
    out(`The desktop app's background service is stopped on this Mac${['start', 'restart', 'status'].includes(action)
      ? '. Start it from the SintBot app.' : '; it was left as it is.'}\n`)
    return action === 'uninstall' ? 0 : action === 'status' ? 3 : 1
  }
  if (action !== 'status') {
    if (fs.existsSync(file) && !own) {
      out(`${file} does not start SintBot; it was left as it is.\n`)
      return 1
    }
    if (own?.desktop) {
      out('The desktop app runs SintBot\'s background service on this Mac; it was not changed. Use the app, and upgrade in the console under Settings → Software updates.\n')
      return action === 'install' ? 0 : 1
    }
    if (own && !own.mine) {
      out(`The background service ${label} was set up another way; it was left as it is.\n`)
      return action === 'install' ? 0 : 1
    }
  }

  if (action === 'install') {
    if (typeof entry !== 'string' || !isEntry(entry)) {
      out(`Only an installed SintBot (…/lib/node_modules/sintbot/bin/sintbot-v2.js) can be registered as the background service, not ${entry}.\n`)
      return 1
    }
    // launchd runs the job as this account, whatever HOME says: a HOME that is
    // not the account's own would put the job's files in one place and run it in another.
    if (path.resolve(home) !== path.resolve(accountHome)) {
      out(`HOME (${home}) is not this account's home folder, so no background service was registered.\n`)
      return 1
    }
    const separate = !!(values['data-dir'] && values['ui-port'])
    if (appParked?.desktop) {
      out('The desktop app\'s background service is stopped on this Mac; it was left stopped. Start it from the SintBot app.\n')
      return 0
    }
    // Registering this command's own job again is not a second service.
    const others = own ? [] : sintbotJobs(home, read).filter(job => job.file !== file)
    if (others.length && !separate) {
      out(`SintBot already runs as a background service on this Mac (${others.map(job => job.label).join(', ')}); it was not changed and no second one was registered. Upgrade it in its console under Settings → Software updates.\n`)
      return 0
    }
    let port = values['ui-port'] ? Number(values['ui-port']) : null
    if (port !== null && (!Number.isSafeInteger(port) || port < 1 || port > 65535)) throw new Error('--ui-port must be a port number')
    let dataDir = values['data-dir'] ? path.resolve(values['data-dir']) : null
    let start = entry
    if (own) {
      // Registered again with no folders of its own (the installer run again):
      // the folders and port the service had are kept.
      if (!values['data-dir'] && !values['ui-port']) {
        dataDir = argAfter(own.args, '--data-dir')
        const kept = Number(argAfter(own.args, '--ui-port'))
        if (Number.isSafeInteger(kept) && kept > 0) port = kept
        if (dataDir || port) out(`Keeping this service's own ${[dataDir && `data folder ${dataDir}`, port && `port ${port}`].filter(Boolean).join(' and ')}\n`)
      }
      // A newer version the service upgraded itself to (from the console) is kept: never a downgrade.
      const { stableVersion, compareVersion } = require('./updater')
      const had = versionOf(own.args[1])
      if (had && fs.existsSync(own.args[1]) && compareVersion(stableVersion(had), stableVersion(version)) > 0) {
        start = own.args[1]
        out(`Keeping version ${had}, which the service upgraded itself to\n`)
      }
    }
    const candidates = String(env.PATH || '').split(':').filter(Boolean).map(dir => path.join(dir, 'node'))
    const node = svc.stableNodeBin({ execPath, candidates })
    const args = [node.bin, start, 'start', '--ui', '--no-open']
    if (port && port !== DEFAULT_PORT) args.push('--ui-port', String(port))
    if (dataDir) args.push('--data-dir', dataDir, '--config', path.join(dataDir, 'config.json'))
    // Outside the data folder, where the desktop app keeps it too.
    const log = path.join(home, 'Library', 'Logs', 'SintBot', label === LABEL ? 'daemon.log' : `${label}.log`)
    const job = { label, args, home, log, env: {
      PATH: svc.buildPath([path.dirname(node.bin), ...executorDirs(env.PATH)], env.PATH),
      HOME: home, LANG: 'en_US.UTF-8', [MARKER]: '1' } }
    if (node.warn) out(`Note: Node.js runs from a versioned path (${node.bin}); after changing Node.js versions, run sintbot service install again.\n`)
    if (values['dry-run']) { out(`# ${file}\n${plistXml(job)}`); return 0 }
    const url = `http://127.0.0.1:${consolePort(args, home)}/`
    // SintBot already running outside this job (a terminal) would keep the new
    // job from starting. This job's own running service is replaced below.
    if (!loaded()?.running) {
      let holder = null, used = false
      // A service just stopped (the installer stops the one it replaces) may take a moment to let go.
      for (let i = 0; i < 15; i++) {
        holder = busy.lockHolder(stateDirOf(args, home)); used = await busy.portInUse(consolePort(args, home))
        if (!holder && !used) break
        await pause(1000)
      }
      if (holder) { out(`SintBot is already running outside a background service (process ${holder}). Stop it first (Ctrl-C in its terminal), then run sintbot service install again.\n`); return 1 }
      if (used) { out(`Another program answers at ${url}. Quit it, then run sintbot service install again.\n`); return 1 }
    }
    fs.mkdirSync(path.dirname(log), { recursive: true, mode: 0o700 })
    writeAtomic(file, plistXml(job))
    // Registering it again starts it, also after a stop.
    if (setAside) fs.rmSync(parkedFile, { force: true })
    // A label left disabled (by hand, or by an earlier stop) would not load.
    launchctl('enable', target)
    const steps = svc.launchdReload({ label, file, runCommand, domain, ...(wait ? { wait } : {}) })
    const failed = steps.find(step => !step.ok)
    if (failed) { out(`The background service could not be registered: ${failed.cmd}: ${String(failed.err).split('\n')[0]}\n`); return 1 }
    const page = await awaitPage(url, { fetchImpl, pause, tries: pageTries })
    out(`Background service registered: it starts when you log in and again if it stops.\nLog: ${log}\n`)
    if (page === 'setup' || page === 'console') {
      if (values.open) openUrl(url)
      out(page === 'setup'
        ? `SintBot is running. Finish setup in the browser${values.open ? ' page that just opened' : ''}: ${url}\n`
        : `SintBot is running. Its console is at ${url}\n`)
    } else if (page === 'other') {
      out(`Another program answers at ${url}, so SintBot cannot show its page there. Quit it, then run: sintbot service restart\n`)
    } else out(`SintBot is starting. Open ${url} in your browser in a moment.\n`)
    return 0
  }
  if (action === 'status') {
    const st = loaded()
    out(`Background service: ${st?.running ? `running (pid ${st.pid})` : st ? 'loaded, not running'
      : parked ? 'stopped; it stays stopped until: sintbot service start' : own ? 'installed, not running' : 'not installed'}\n`)
    return st?.running ? 0 : st || own ? 3 : 4
  }
  if (!own && action !== 'uninstall') {
    out('No background service is installed. Register it with: sintbot service install\n')
    return 4
  }
  if (action === 'start' || action === 'restart') {
    if (parked) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.renameSync(parkedFile, file)
    } else if (setAside) fs.rmSync(parkedFile, { force: true })
    launchctl('enable', target)
    const st = loaded()
    if (action === 'start' && st?.running) { out('The background service is already running.\n'); return 0 }
    const r = st ? launchctl('kickstart', ...(action === 'restart' ? ['-k'] : []), target) : launchctl('bootstrap', domain, file)
    out(r.ok ? `Background service ${action === 'restart' ? 'restarted' : 'started'}.\n` : `${action === 'restart' ? 'Restart' : 'Start'} failed: ${String(r.err || 'unknown error').split('\n')[0]}\n`)
    return r.ok ? 0 : 1
  }
  if (action === 'stop') {
    const st = loaded()
    const r = st ? launchctl('bootout', target) : { ok: true }
    if (!r.ok && !svc.launchdServiceMissing(r.err)) { out(`Stop failed: ${String(r.err).split('\n')[0]}\n`); return 1 }
    // Kept from starting at the next login until `start`: its file is set aside.
    if (!parked) {
      try {
        fs.mkdirSync(path.dirname(parkedFile), { recursive: true, mode: 0o700 })
        fs.renameSync(file, parkedFile)
      } catch (error) {
        out(`${st ? 'Background service stopped' : 'The background service was not running'}, but its job file could not be set aside (${error.message}); it starts again when you log in.\n`)
        return 1
      }
    }
    // A label an earlier version's stop left disabled would keep any job of
    // this name from loading (the desktop app's too); nothing is in
    // LaunchAgents under it now, so enabling it starts nothing.
    launchctl('enable', target)
    out(`${st ? 'Background service stopped.' : 'The background service was not running.'} It stays stopped, also after you log in again, until: sintbot service start\n`)
    return 0
  }
  if (action === 'uninstall') {
    const r = launchctl('bootout', target)
    const failed = !r.ok && !svc.launchdServiceMissing(r.err)
    launchctl('enable', target)
    const removed = fs.existsSync(file) || setAside
    if (removed && !failed) { fs.rmSync(file, { force: true }); if (setAside) fs.rmSync(parkedFile, { force: true }) }
    if (failed) { out(`Uninstall failed: ${String(r.err).split('\n')[0]}\n`); return 1 }
    out(removed ? 'Background service stopped and removed. Settings, history and logs are kept.\n' : 'No background service was installed.\n')
    return 0
  }
  throw new Error(USAGE)
}

// Where a stopped job's file is kept, out of LaunchAgents so no login starts
// it: by this command's stop, and by the desktop app's (its own label only).
function parkedJobFiles(home, label) {
  const dir = path.join(home, '.local', 'share', 'sintbot', 'launchd')
  return { terminal: path.join(dir, 'terminal', `${label}.plist`), app: label === LABEL ? path.join(dir, `${LABEL}.plist`) : null }
}

module.exports = { runMacServiceCommand, parkedJobFiles, sintbotJobs, executorDirs, plistXml, LABEL, MARKER, USAGE }
