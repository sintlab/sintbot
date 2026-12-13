'use strict'
// The robot browser's job as the system has it, and waking it. src/botbrowser.js
// prepares the job (its file and a handle file naming it) and puts the browser
// to sleep; a tool call (src/browsermcp.js), a script (`sintbot browser wake`)
// and the console wake it through here. Kept light: the executors' browser
// server loads it before its first tool call, without the built-in core.
//
// The browser never runs all the time: it is the same program as the person's
// own Chrome, and while it runs and theirs does not, the Dock and links opened
// from other apps land in it.
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const run = (file, args) => execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 })
const uid = () => (typeof process.getuid === 'function' ? process.getuid() : 0)
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
// A close under way gets this long to finish before a wake goes ahead anyway;
// a marker older than this was left by a close that never finished.
const CLOSING_WAIT_MS = 20_000
const CLOSING_STALE_MS = 60_000

// The files of the robot browser in its folder (<data>/browsers): the job the
// system loads, the handle that names it, when it was last used, and the
// marker a close holds.
function filesIn(dir) {
  return { plist: path.join(dir, 'robot-job.plist'), handle: path.join(dir, 'robot.json'),
    use: path.join(dir, 'robot.use'), closing: path.join(dir, 'robot.closing') }
}

function readHandle(file) {
  let h
  try { h = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
  const ok = h && typeof h.label === 'string' && h.label.startsWith('com.sintbot.browser.') &&
    [h.plist, h.dataDir, h.use, h.closing].every(p => typeof p === 'string' && path.isAbsolute(p)) &&
    Number.isSafeInteger(h.port) && h.port >= 1024 && h.port <= 65535 && Number.isSafeInteger(h.waitMs) && h.waitMs > 0
  return ok ? h : null
}

// The job as launchd has it: loaded or not, its process, and whether its
// arguments name this data directory (a job of this label that does not is
// not trusted with anything).
function jobOf(label, dataDir, exec = run) {
  let out
  try { out = exec('launchctl', ['print', `gui/${uid()}/${label}`]) } catch { return { loaded: false, pid: '', ours: false } }
  const pid = /^\s*pid = (\d+)/m.exec(out)?.[1] || ''
  const ours = String(out).split('\n').some(line => line.trim() === `--user-data-dir=${dataDir}`)
  return { loaded: true, pid, ours }
}

// Every listening TCP socket (on one port, when given): [{ pid, host, port }].
function tcpListeners(exec = run, port = null) {
  let output
  // -b -w: no kernel call that can block on a network volume, no warnings.
  try { output = exec('/usr/sbin/lsof', ['-b', '-w', '-nP', port ? `-iTCP:${port}` : '-iTCP', '-sTCP:LISTEN', '-Fpn']) } catch (error) {
    if (error && error.status === 1 && !String(error.stderr || '').trim()) return [] // no match
    throw error
  }
  const out = []
  let pid = ''
  for (const line of String(output).split('\n')) {
    if (line.startsWith('p')) pid = line.slice(1)
    const m = /^n(.+):(\d+)$/.exec(line)
    if (m) out.push({ pid, host: m[1], port: Number(m[2]) })
  }
  return out
}

// The robot browser holds `port`: the job is ours, it has a process, and that
// process is all that listens there, on this machine only.
function ownsPort({ label, dataDir, port }, exec = run) {
  const j = jobOf(label, dataDir, exec)
  if (!j.loaded || !j.pid || !j.ours) return false
  let list
  try { list = tcpListeners(exec, port).filter(l => l.port === port) } catch { return false }
  return list.length > 0 && list.every(l => l.pid === j.pid && (l.host === '127.0.0.1' || l.host === '[::1]'))
}

// The browser's own answer on its port. Plain http, never a proxy: the
// executor's environment may name one for everything else.
function versionAt(url, { timeoutMs = 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${url}/json/version`, { timeout: timeoutMs, agent: false }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('error', reject)
      res.on('data', c => { body += c })
      res.on('end', () => { if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`)); try { resolve(JSON.parse(body)) } catch (e) { reject(e) } })
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
  })
}

const urlOf = port => `http://127.0.0.1:${port}`

// What answers on the browser's port now: 'ours', 'foreign' or 'none'.
async function whoAnswers(h, { exec = run, probe = versionAt } = {}) {
  let v = null
  try { v = await probe(urlOf(h.port), { timeoutMs: 1000 }) } catch {}
  if (!v) return { who: 'none', version: '' }
  return ownsPort(h, exec) ? { who: 'ours', version: String(v.Browser || '') } : { who: 'foreign', version: '' }
}

function touch(file, now = Date.now()) {
  try { fs.closeSync(fs.openSync(file, 'a', 0o600)); const t = new Date(now); fs.utimesSync(file, t, t) } catch {}
}
function lastUse(file) {
  try { return fs.statSync(file).mtimeMs } catch { return 0 }
}

// The marker a close holds while it runs: a link to the closing process's id,
// made only when absent. One left by a process that is gone, or older than a
// close ever takes (the id may have gone to another process), is cleared.
function closingHeld(file, now = Date.now) {
  let pid
  try { pid = Number(fs.readlinkSync(file)) } catch (error) { return error.code !== 'ENOENT' }
  let old = false
  try { old = now() - fs.lstatSync(file).mtimeMs > CLOSING_STALE_MS } catch {}
  if (old) { try { fs.unlinkSync(file) } catch {} return false }
  try { process.kill(pid, 0); return true } catch (error) {
    if (error.code === 'EPERM') return true
    try { fs.unlinkSync(file) } catch {}
    return false
  }
}
function holdClosing(file) {
  if (closingHeld(file)) return false
  try { fs.symlinkSync(String(process.pid), file); return true } catch { return false }
}
function releaseClosing(file) {
  try { if (Number(fs.readlinkSync(file)) === process.pid) fs.unlinkSync(file) } catch {}
}

// Wakes the robot browser named by the handle file and waits for it to answer
// as itself. The use is written first: a close that starts after it sees the
// use and does not close; one already under way is waited for, then the job
// is loaded and started again (it is not started by being loaded, nor again
// when it exits: only a wake starts it). Turning the browser off takes the
// handle away first, so a wake that comes then, or got this far before it,
// starts nothing. { ok: true, url, version } or { ok: false, reason }: 'off'
// (no handle: the browser is not on), 'foreign' (something else holds its
// port), 'start' (it did not answer in time).
// `use: false` (the service's own short work, in the process that closes
// it): the time of the last use is left alone, so a use written meanwhile is
// always someone else's.
async function wake(handleFile, { exec = run, probe = versionAt, wait = pause, now = Date.now, use = true } = {}) {
  const h = readHandle(handleFile)
  if (!h) return { ok: false, reason: 'off' }
  if (use) touch(h.use, now())
  const closeDone = async () => { for (let waited = 0; closingHeld(h.closing, now) && waited < CLOSING_WAIT_MS; waited += 250) await wait(250) }
  await closeDone()
  let seen = await whoAnswers(h, { exec, probe })
  if (seen.who === 'ours') return { ok: true, url: urlOf(h.port), version: seen.version }
  if (seen.who === 'foreign' && jobOf(h.label, h.dataDir, exec).pid === '') return { ok: false, reason: 'foreign' }
  // A close may have begun while it looked: let it finish, and start nothing once the handle is gone.
  await closeDone()
  if (!readHandle(handleFile)) return { ok: false, reason: 'off' }
  if (!jobOf(h.label, h.dataDir, exec).loaded) {
    // Two wakes at once: the second load is refused while the first stands.
    try { exec('launchctl', ['bootstrap', `gui/${uid()}`, h.plist]) } catch {}
  }
  const j = jobOf(h.label, h.dataDir, exec)
  if (j.loaded && j.ours && !j.pid) { try { exec('launchctl', ['kickstart', `gui/${uid()}/${h.label}`]) } catch {} }
  for (let waited = 0; ; waited += 300) {
    // Chrome may still have been quitting when it was started: start it once it has gone.
    const now2 = jobOf(h.label, h.dataDir, exec)
    if (waited > 0 && now2.loaded && now2.ours && !now2.pid) { try { exec('launchctl', ['kickstart', `gui/${uid()}/${h.label}`]) } catch {} }
    seen = await whoAnswers(h, { exec, probe })
    if (seen.who === 'ours') { if (use) touch(h.use, now()); return { ok: true, url: urlOf(h.port), version: seen.version } }
    if (waited >= h.waitMs) return { ok: false, reason: seen.who === 'foreign' ? 'foreign' : 'start' }
    await wait(300)
  }
}

module.exports = { filesIn, readHandle, jobOf, tcpListeners, ownsPort, versionAt, whoAnswers, urlOf, touch, lastUse,
  closingHeld, holdClosing, releaseClosing, wake, uid, run, pause, CLOSING_WAIT_MS, CLOSING_STALE_MS }
