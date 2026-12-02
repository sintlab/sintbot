'use strict'

// The process the Windows service task runs: `node winservicehost.js <definition.json>`.
// It does for the service what launchd does on macOS: starts it with the
// definition's environment and working directory, appends its output to the
// log files, and starts it again after any exit (a clean exit too: the
// console restart and seal rely on that), never sooner than ThrottleInterval
// seconds after the previous start. A stop asks the service first (an IPC
// message it treats as SIGTERM) and ends its process tree only after the
// grace period. One host per task: the control pipe is the lock.
//
// Requests on the pipe, one JSON line each: status, restart (wait:true answers
// once the new process runs), stop (answers once the service has exited; the
// host then exits). The host also stops when the task ends: the task's own
// process (conhost) going away is that signal.

const fs = require('node:fs')
const path = require('node:path')
const net = require('node:net')
const { spawn, execFile } = require('node:child_process')
const win = require('./winservice')

const STOP_TIMEOUT_MS = 30_000

function validSpec(spec) {
  const args = spec?.ProgramArguments
  if (!win.validTaskName(spec?.Label) || !Array.isArray(args) || args.length < 2 ||
      !args.every(arg => typeof arg === 'string' && arg)) {
    throw new Error('The service definition is incomplete')
  }
  return spec
}

function defaultKillTree(pid, platform = process.platform) {
  if (platform === 'win32') {
    execFile(win.systemExe('taskkill.exe'), ['/T', '/F', '/PID', String(pid)], { windowsHide: true }, () => {})
  } else {
    try { process.kill(pid, 'SIGKILL') } catch {}
  }
}

function createHost({ spec, specFile, platform = process.platform, baseEnv = process.env, spawnChild = spawn,
  killTree = pid => defaultKillTree(pid, platform), now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  stopTimeoutMs = STOP_TIMEOUT_MS, log = () => {}, outFd = 'ignore', errFd = 'ignore' }) {
  validSpec(spec)
  const [program, ...args] = spec.ProgramArguments
  const throttleMs = (Number.isFinite(spec.ThrottleInterval) ? spec.ThrottleInterval : win.THROTTLE_SECONDS) * 1000
  const keepAlive = spec.KeepAlive !== false
  let child = null
  let exited = null
  let lastStart = -Infinity
  let pending = null
  let stopping = null
  let starts = 0
  let lastExit = null
  let queue = Promise.resolve()

  function start() {
    pending = null
    if (stopping || child) return
    lastStart = now()
    starts += 1
    const env = win.childEnv(spec, { base: baseEnv, specFile, hostPid: process.pid, platform })
    let proc
    try {
      proc = spawnChild(program, args, { cwd: spec.WorkingDirectory || undefined, env,
        stdio: ['ignore', outFd, errFd, 'ipc'], windowsHide: true })
    } catch (error) {
      log(`service did not start: ${error.message}`)
      return afterExit(null, null)
    }
    child = proc
    exited = new Promise(resolve => {
      let settled = false
      const done = (code, signal) => {
        if (settled) return
        settled = true
        if (child === proc) child = null
        lastExit = { code, signal, at: now() }
        resolve()
        afterExit(code, signal)
      }
      proc.once('exit', done)
      proc.once('error', error => { log(`service did not start: ${error.message}`); done(null, null) })
    })
    log(`service started (pid ${proc.pid})`)
  }

  // KeepAlive: after any exit, start again unless stopping or restarting.
  let holding = false
  function afterExit(code, signal) {
    if (code !== null || signal !== null) log(`service exited (code ${code}, signal ${signal})`)
    if (stopping || holding || !keepAlive) return
    const delay = Math.max(0, lastStart + throttleMs - now())
    if (delay > 0) log(`starting it again in ${Math.ceil(delay / 1000)} s`)
    pending = setTimer(start, delay)
  }

  // Ask, then force after the grace period. Resolves when the process is gone.
  async function stopChild(reason) {
    const proc = child
    if (!proc) return
    const gone = exited
    try { if (proc.connected) proc.send({ type: win.STOP_MESSAGE, reason }) } catch {}
    const force = setTimer(() => {
      log(`service did not stop within ${Math.round(stopTimeoutMs / 1000)} s; ending its processes`)
      killTree(proc.pid)
    }, stopTimeoutMs)
    await gone
    clearTimer(force)
  }

  function serial(task) {
    const next = queue.then(task, task)
    queue = next.catch(() => {})
    return next
  }

  function restart() {
    return serial(async () => {
      if (stopping) return { ok: false, error: 'stopping' }
      if (pending) { clearTimer(pending); pending = null }
      holding = true
      try { await stopChild('restart') } finally { holding = false }
      if (!stopping) start()
      return { ok: !!child, childPid: child?.pid || null }
    })
  }

  function stop(reason = 'stop') {
    if (!stopping) {
      stopping = (async () => {
        if (pending) { clearTimer(pending); pending = null }
        await queue
        await stopChild(reason)
        log(`host stopped (${reason})`)
        return { ok: true, stopped: true, lastExit }
      })()
    }
    return stopping
  }

  const status = () => ({ ok: true, hostPid: process.pid, childPid: child?.pid || null, label: spec.Label,
    starts, lastExit, stopping: !!stopping })

  start()
  return { status, restart, stop, get child() { return child } }
}

// The control pipe. A second host finds it taken and leaves.
function serveControl(host, { pipe, platform = process.platform, onStopped = () => {} }) {
  const server = net.createServer(conn => {
    let buffer = ''
    conn.setEncoding('utf8')
    conn.on('error', () => {})
    conn.on('data', async chunk => {
      buffer += chunk
      const end = buffer.indexOf('\n')
      if (end < 0) return
      const line = buffer.slice(0, end)
      buffer = ''
      let message
      try { message = JSON.parse(line) } catch { return conn.end(JSON.stringify({ ok: false, error: 'bad request' }) + '\n') }
      const reply = value => new Promise(resolve => conn.end(JSON.stringify(value) + '\n', resolve))
      if (message.cmd === 'status') return reply(host.status())
      if (message.cmd === 'restart') {
        if (message.wait) return reply(await host.restart())
        await reply({ ok: true, accepted: true })
        return host.restart()
      }
      if (message.cmd === 'stop') {
        const result = await host.stop(message.reason || 'stop requested')
        await reply(result)
        return onStopped()
      }
      return reply({ ok: false, error: 'unknown request' })
    })
  })
  const listen = () => new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(pipe, () => { server.off('error', reject); resolve() })
  })
  return {
    server,
    async open() {
      try { await listen() } catch (error) {
        if (error.code !== 'EADDRINUSE' || platform === 'win32') throw error
        // A socket file left by a host that is gone (POSIX only; pipes vanish with their owner).
        const answered = await win.hostRequest('', { cmd: 'status' }, { pipe, timeoutMs: 2_000 })
        if (answered.ok || !answered.absent) throw error
        fs.rmSync(pipe, { force: true })
        await listen()
      }
    },
    close: () => new Promise(resolve => server.close(() => resolve())),
  }
}

// The service treats the host's stop request, or the host going away, as
// SIGTERM. Call once at startup; does nothing outside the Windows host.
function acceptHostStop(proc = process) {
  if (typeof proc.send !== 'function' || !proc.env?.[win.ENV_SPEC]) return false
  proc.on('message', message => { if (message?.type === win.STOP_MESSAGE) proc.emit('SIGTERM', 'SIGTERM') })
  proc.on('disconnect', () => proc.emit('SIGTERM', 'SIGTERM'))
  // The channel must not keep the service alive by itself.
  proc.channel?.unref?.()
  return true
}

async function main(specFile, { platform = process.platform } = {}) {
  const spec = validSpec(win.readSpec(specFile))
  for (const file of [spec.StandardOutPath, spec.StandardErrorPath]) {
    if (file) fs.mkdirSync(path.dirname(file), { recursive: true })
  }
  const open = file => (file ? fs.openSync(file, 'a') : 'ignore')
  const errFd = open(spec.StandardErrorPath)
  const outFd = spec.StandardOutPath && spec.StandardOutPath === spec.StandardErrorPath ? errFd : open(spec.StandardOutPath)
  const log = message => {
    if (typeof errFd !== 'number') return
    try { fs.writeSync(errFd, `${new Date().toISOString()} SintBot service host · ${message}\n`) } catch {}
  }
  // Take the pipe before starting anything: a second host must not start a second service.
  let host = null
  const facade = {
    status: () => (host ? host.status() : { ok: true, hostPid: process.pid, childPid: null, starting: true }),
    restart: () => (host ? host.restart() : Promise.resolve({ ok: false, error: 'starting' })),
    stop: reason => (host ? host.stop(reason) : Promise.resolve({ ok: true, stopped: true })),
  }
  let control
  const exit = () => { control.close().finally(() => process.exit(0)) }
  control = serveControl(facade, { pipe: win.controlPath(spec.Label, { platform }), platform, onStopped: exit })
  try { await control.open() } catch (error) {
    log(error.code === 'EADDRINUSE' ? 'another host is already running this service; leaving' : `control pipe: ${error.message}`)
    process.exitCode = error.code === 'EADDRINUSE' ? 0 : 1
    return
  }
  host = createHost({ spec, specFile, platform, log, outFd, errFd })
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) {
    process.on(signal, () => { host.stop(signal).then(exit) })
  }
  // The task ended (its conhost is gone): stop with it.
  const parent = process.ppid
  if (platform === 'win32') {
    setInterval(() => { if (!win.alive(parent)) host.stop('the scheduled task ended').then(exit) }, 2_000).unref()
  }
  process.on('uncaughtException', error => {
    log(`host failed: ${error?.stack || error}`)
    host.stop('host failure').then(() => process.exit(1))
  })
  log(`host running (pid ${process.pid})`)
}

if (require.main === module) {
  const file = process.argv[2]
  if (!file) { process.stderr.write('usage: node winservicehost.js <service definition>\n'); process.exit(2) }
  main(file).catch(error => { process.stderr.write(`${error?.message || error}\n`); process.exit(1) })
}

module.exports = { createHost, serveControl, acceptHostStop, validSpec, main, STOP_TIMEOUT_MS }
