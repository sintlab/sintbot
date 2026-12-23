// Installs the executors (Claude Code, Codex) a new Mac does not have yet,
// from the setup page, in the background: the page never waits on it and the
// scan is never blocked. Each package goes into its own prefix under SintBot's
// tools folder (next to `releases/`; `tools/pkg/<name>`), so the two install at
// the same time without sharing an npm lockfile; `tools/bin/<name>` links to
// it (Windows: `tools/bin/<name>.cmd` starts it, since links need rights a
// normal user lacks there). Never the system npm prefix: no sudo, and an executor the person
// installed themselves is never touched. Together they take about 750 MB.
// The desktop app already puts `<root>/tools/bin` on the service PATH; the
// service entry adds it at start (`toolsBinOnPath`) for terminal installs.
//
// Registry: the person's own npm registry when they set one; otherwise the
// official one if it answers, else the mainland mirror (same rule as
// src/installdeps.js, which the terminal wizard uses).
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const installdeps = require('./installdeps')
const { runnableCommand, killChildTree } = require('./agent/winexec')

const NAMES = Object.freeze(['claude', 'codex'])
const TAIL = 600
// How the service log shows an executor its start installs again (createRunnerHeal
// below): a line when it begins and one when it ends, either way. The console
// upgrade's switch reads them to give the install a phase of its own
// (src/c2upgradeswitch.js), so the lines below keep these words.
const HEAL_LOG = Object.freeze({
  begins: /\b(?:claude|codex) is missing; installing it before the service starts/,
  ends: /\b(?:claude|codex) (?:installed: |install failed \(|not installed: |did not answer --version after install)/,
})
// Both packages unpack to about 750 MB; ask for headroom before starting.
const MIN_FREE_BYTES = 2 * 1024 ** 3

function freeBytes(dir) {
  try { const st = fs.statfsSync(dir); return Number(st.bavail) * Number(st.bsize) } catch { return Infinity }
}

function toolsRoot(env = process.env, home = require('node:os').homedir()) {
  const releases = env.SINTBOT_RELEASES_DIR
  const base = releases && path.isAbsolute(releases) ? path.dirname(releases) : path.join(home, '.local', 'share', 'sintbot')
  return path.join(base, 'tools')
}

function toolsBin(env, home) { return path.join(toolsRoot(env, home), 'bin') }

// Appends the tools bin to PATH (lowest priority: a person's own install wins).
function toolsBinOnPath(env = process.env, home) {
  const bin = toolsBin(env, home)
  const parts = String(env.PATH || '').split(path.delimiter).filter(Boolean)
  if (!parts.includes(bin)) parts.push(bin)
  // Codex installed here is a node script (`#!/usr/bin/env node`); a Mac with
  // only the desktop app's own node has no other, so that node goes last too.
  const node = path.dirname(process.execPath)
  if (!parts.includes(node)) parts.push(node)
  env.PATH = parts.join(path.delimiter)
  return env.PATH
}

function npmBin() {
  const sibling = path.join(path.dirname(process.execPath), 'npm')
  return fs.existsSync(sibling) ? sibling : 'npm'
}

// Runs npm without a shell; resolves { code, out } with a bounded output tail.
function runNpm(args, { env, timeout = 15 * 60_000, spawnImpl = spawn } = {}) {
  return new Promise(resolve => {
    let out = ''
    let child
    // Windows: npm is npm.cmd, started through cmd.exe. POSIX: unchanged.
    const { file, spawnArgs } = runnableCommand(npmBin(), args)
    try { child = spawnImpl(file, spawnArgs, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }) } catch (error) {
      return resolve({ code: -1, out: String(error?.message || error) })
    }
    const keep = chunk => { out = (out + String(chunk)).slice(-4000) }
    child.stdout?.on('data', keep)
    child.stderr?.on('data', keep)
    const timer = setTimeout(() => killChildTree(child, 'SIGTERM'), timeout)
    child.on('error', error => { clearTimeout(timer); resolve({ code: -1, out: `${out}\n${error.message}` }) })
    child.on('close', code => { clearTimeout(timer); resolve({ code: code ?? -1, out }) })
  })
}

// Plain-language reason for a failed install, from npm's output.
function failureReason(out) {
  const text = String(out || '')
  if (/ENOSPC/.test(text)) return 'disk'
  if (/EACCES|EPERM/.test(text)) return 'permission'
  if (/ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|network|fetch failed|socket hang up/i.test(text)) return 'network'
  return 'other'
}

// Where `npm install -g --prefix <own>` puts an executor's command, and the
// shared command in tools/bin that starts it. POSIX: <own>/bin/<name>, linked.
// Windows: npm writes <own>/<name>.cmd; tools/bin/<name>.cmd calls it.
function layout(platform, bin, own, name) {
  if (platform !== 'win32') return { target: path.join(own, 'bin', name), shared: path.join(bin, name) }
  return { target: path.join(own, name), shared: path.join(bin, `${name}.cmd`) }
}
function placeShared(platform, bin, target, shared) {
  const tmp = `${shared}.${process.pid}.tmp`
  try { fs.rmSync(tmp, { force: true }) } catch {}
  if (platform === 'win32') {
    // Relative to the .cmd's own folder, as the link is to the link's folder.
    fs.writeFileSync(tmp, `@"%~dp0${path.win32.relative(bin, target)}.cmd" %*\r\n`)
  } else fs.symlinkSync(path.relative(bin, target), tmp)
  fs.renameSync(tmp, shared)
}

// `names` / `packages` / `minFree`: another set installed the same way (the
// robot browser's tool, src/botbrowser.js); by default the two executors.
function createRunnerInstaller({ env = process.env, home, run = runNpm, probe = installdeps.probeCli,
  isInstalled = () => false, log = () => {}, free = freeBytes, platform = process.platform,
  names: ownNames = NAMES, packages = installdeps.PACKAGES, minFree = MIN_FREE_BYTES } = {}) {
  const prefix = toolsRoot(env, home)
  const bin = path.join(prefix, 'bin')
  const state = Object.fromEntries(ownNames.map(name => [name, { phase: 'idle', reason: '', version: '', tail: '' }]))
  let registryPick = null
  const childEnv = () => {
    const out = {}
    for (const key of ['PATH', 'HOME', 'USER', 'TMPDIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
      'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy', 'LANG', 'LC_ALL', 'npm_config_registry',
      // What npm and cmd.exe need on Windows (its cache and config live under them).
      ...(platform === 'win32' ? ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT'] : [])]) {
      if (env[key] !== undefined) out[key] = env[key]
    }
    // npm's own shebang needs a node; the one running SintBot is always there.
    out.PATH = [path.dirname(process.execPath), out.PATH || ''].filter(Boolean).join(path.delimiter)
    return out
  }
  const pickRegistry = async () => {
    if (registryPick) return registryPick
    registryPick = (async () => {
      const configured = await run(['config', 'get', 'registry'], { env: childEnv(), timeout: 15_000 })
      const value = configured.code === 0 ? String(configured.out || '').trim().split('\n').pop().trim() : ''
      if (value && !/^https?:\/\/registry\.npmjs\.org\/?$/i.test(value)) return installdeps.chooseRegistry(value, false)
      const ping = await run(['ping', '--registry', 'https://registry.npmjs.org/', '--fetch-timeout=6000', '--fetch-retries=0'], { env: childEnv(), timeout: 20_000 })
      return installdeps.chooseRegistry(value, ping.code === 0)
    })()
    return registryPick
  }
  async function installOne(name) {
    const s = state[name]
    s.phase = 'installing'; s.reason = ''; s.tail = ''
    try {
      const own = path.join(prefix, 'pkg', name)
      fs.mkdirSync(own, { recursive: true, mode: 0o755 })
      fs.mkdirSync(bin, { recursive: true, mode: 0o755 })
      if (free(prefix) < minFree) { s.phase = 'failed'; s.reason = 'disk'; log(`${name} not installed: not enough free disk space`); return }
      const { registry } = await pickRegistry()
      const args = installdeps.installArgs(packages[name], registry)
      // `install -g` into this executor's own prefix: the binary lands in <own>/bin.
      args.splice(2, 0, '--prefix', own)
      args.push('--no-audit', '--no-fund')
      log(`installing ${name}${registry ? ` from ${registry}` : ''}`)
      const r = await run(args, { env: childEnv() })
      s.tail = String(r.out || '').trim().slice(-TAIL)
      if (r.code !== 0) { s.phase = 'failed'; s.reason = failureReason(r.out); log(`${name} install failed (${s.reason})`); return }
      const { target, shared } = layout(platform, bin, own, name)
      const check = probe(target, { name })
      if (!check.ok) { s.phase = 'failed'; s.reason = 'verify'; s.tail = String(check.error || '').slice(-TAIL); log(`${name} did not answer --version after install`); return }
      // The shared bin points at the executor's own prefix; replaced atomically.
      placeShared(platform, bin, target, shared)
      s.phase = 'done'; s.version = check.version
      toolsBinOnPath(env, home)
      log(`${name} installed: ${check.version}`)
    } catch (error) {
      s.phase = 'failed'; s.reason = failureReason(error?.message); s.tail = String(error?.message || error).slice(-TAIL)
      log(`${name} install failed (${s.reason})`)
    }
  }
  const running = new Set()
  return {
    prefix, bin,
    // Starts the executors that are missing and not already installing or
    // installed. They run side by side (each has its own prefix).
    ensure(names = ownNames) {
      const started = []
      for (const name of names) {
        if (!ownNames.includes(name)) continue
        const s = state[name]
        if (s.phase === 'installing' || s.phase === 'queued' || s.phase === 'done') continue
        if (isInstalled(name)) { s.phase = 'present'; continue }
        s.phase = 'queued'; s.reason = ''
        started.push(name)
        const job = installOne(name).finally(() => running.delete(job))
        running.add(job)
      }
      return started
    },
    // An install cut short (the service restarted mid-way) leaves its own
    // prefix without the shared link: started again at the next service start.
    resume() {
      return this.ensure(ownNames.filter(name => fs.existsSync(path.join(prefix, 'pkg', name)) &&
        !fs.existsSync(layout(platform, bin, path.join(prefix, 'pkg', name), name).shared)))
    },
    snapshot: () => Object.fromEntries(ownNames.map(name => [name, { phase: state[name].phase, reason: state[name].reason, version: state[name].version }])),
    idle: () => Promise.all([...running]),
  }
}

// Service start: an executor SintBot installs itself has gone missing (the
// installation folder was removed and put back while the settings stayed).
// It is installed again here, once per start, before the conversation that
// needs it is refused. An executor that is present but does not answer, a
// custom executable, and SINTBOT_SETUP_NO_INSTALL=1 are left to the caller's error.
function createRunnerHeal({ assert, present, installer, env = process.env, log = () => {}, checkOnly = false }) {
  const tried = new Set()
  // Executors a check found missing and let through: every conversation that
  // uses one passes the same way, as the start installs it once for them all.
  const deferred = new Set()
  let own = null
  return async function ensureRunnable(provider, cfg) {
    try { return assert(provider, cfg) } catch (error) {
      const name = provider?.runner
      const bin = name === 'codex' ? provider.bin : cfg?.agent?.bin
      if (!NAMES.includes(name) || (bin && bin !== name) || env.SINTBOT_SETUP_NO_INSTALL === '1') throw error
      if (deferred.has(name)) return null
      if (tried.has(name)) throw error
      tried.add(name)
      if (present(name)) throw error
      // A check before an upgrade installs nothing, and does not refuse the new
      // version for what its start puts right: refusing would bring back the old
      // version, which cannot start without the executor either.
      if (checkOnly) { deferred.add(name); log(`${name} is missing; the service installs it when it starts`); return null }
      log(`${name} is missing; installing it before the service starts`)
      own ||= installer()
      own.ensure([name])
      await own.idle()
      if (own.snapshot()[name].phase !== 'done') throw error
      return assert(provider, cfg)
    }
  }
}

module.exports = { createRunnerInstaller, createRunnerHeal, toolsRoot, toolsBin, toolsBinOnPath, failureReason, NAMES, HEAL_LOG }
