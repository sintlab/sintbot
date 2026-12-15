'use strict'
// Running a scheduled script: one shell command in the conversation's project
// folder, its exit code and output collected. The spawn can be injected.

const os = require('node:os')
const { spawn: nodeSpawn } = require('node:child_process')

const IS_WIN = process.platform === 'win32'
const DEFAULT_TIMEOUT_MS = 15 * 60_000 // a script that hangs is ended after this long unless its task sets a limit
const MAX_OUTPUT = 64 * 1024 // per stream; only the end is kept: the failure detail and a handed-over run read the last lines
// In place of a line longer than all that is kept: what is left of it starts part-way through.
const OVERLONG_LINE = '[one line of output over 64 KiB, left out]'
// The redaction knows a private key by both its lines: one whose opening line
// was pushed out of the kept end would go out as it is. So each stream keeps
// track of whether the place it was cut lies inside a key, and when it does,
// what is left of that key (up to its closing line, or all of what is kept
// when none follows) is replaced with the same mark the redaction leaves.
const KEY_LINE = /-----(BEGIN|END) [A-Z ]*PRIVATE KEY-----/g
const KEY_END = /-----END [A-Z ]*PRIVATE KEY-----/
const KEY_LEFT_OUT = '‹redacted:private-key›'
const KEY_LINE_MAX = 200 // a key line that starts before a cut is read whole up to this length
// Whether position `at` of `text` is inside a key, given whether its start
// was. A key line that starts before `at` counts even when `at` cuts it: what
// is left of a cut line is dropped, so the key goes on without its opening
// line, or what follows a cut closing line is outside the key.
function insideKeyAt(text, at, inside) {
  KEY_LINE.lastIndex = 0
  const head = text.slice(0, at + KEY_LINE_MAX)
  let m
  while ((m = KEY_LINE.exec(head)) && m.index < at) inside = m[1] === 'BEGIN'
  return inside
}
function dropKeyRest(s) {
  const end = KEY_END.exec(s)
  return KEY_LEFT_OUT + (end ? s.slice(end.index + end[0].length) : '')
}
const STDIO_GRACE_MS = 1500 // after exit, how long the pipes may stay open (a background process it started still holds stdout)
const KILL_GRACE_MS = 2000 // after the timeout kill, how long to wait for close before settling anyway

// Run one command (through the shell, cwd = the project folder) and collect
// its exit code and both output streams. A timeout kills the whole process tree.
// Always resolves, never rejects: { code, signal, timedOut, stdout, stderr, ms, cwd, error }.
//   code null with error set = the process never started (no shell, no such folder).
// The run settles on **exit**, not on close: close waits until every stdio pipe
//   is closed, and a background process the script started (a daemonized
//   child, `some-server &`) can hold stdout for ever. Settling on close would
//   leave such a run unfinished, or report a script that exited 0 as timed out
//   and kill that process. After exit the streams get a short grace period,
//   then the run settles and both streams are destroyed; after a timeout kill a
//   fallback timer settles it as well when close never comes.
// onChild(child): receives the child process (so a stopping service can end it); optional.
function runScriptTask({ command, cwd, env, timeoutMs = DEFAULT_TIMEOUT_MS, spawn = nodeSpawn, now = Date.now, onChild } = {}) {
  return new Promise((resolve) => {
    const t0 = now()
    let stdout = '', stderr = '', settled = false, timedOut = false, timer = null, graceTimer = null, exited = null
    // A rolling tail: output past the limit pushes the oldest out, so the end is what remains.
    const cut = { stdout: false, stderr: false }
    // Whether the start of what a stream keeps lies inside a private key.
    const inKey = { stdout: false, stderr: false }
    const cap = (s, add, which) => {
      const all = s + add
      if (all.length <= MAX_OUTPUT) return all
      cut[which] = true
      const at = all.length - MAX_OUTPUT
      inKey[which] = insideKeyAt(all, at, inKey[which])
      return all.slice(at)
    }
    // A stream that was cut starts part-way through a line: that part is
    // dropped, as half a secret would not be recognised to be redacted; so is
    // the rest of a private key the cut landed in.
    const whole = (s, which) => {
      if (!cut[which]) return s
      const i = s.indexOf('\n')
      if (i < 0) return OVERLONG_LINE
      const rest = s.slice(i + 1)
      return insideKeyAt(s, i + 1, inKey[which]) ? dropKeyRest(rest) : rest
    }
    let child
    const destroyStreams = () => { try { child && child.stdout && child.stdout.destroy() } catch {} ; try { child && child.stderr && child.stderr.destroy() } catch {} }
    const finish = (r) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (graceTimer) clearTimeout(graceTimer)
      destroyStreams()
      resolve({ code: null, signal: null, error: null, ...r, timedOut, stdout: whole(stdout, 'stdout'), stderr: whole(stderr, 'stderr'), ms: now() - t0, cwd })
    }
    try {
      // detached (POSIX): the child leads its own process group, so a timeout's kill(-pid) ends the shell and the script together; Windows uses taskkill /T.
      child = spawn(command, { cwd, env, shell: true, detached: !IS_WIN, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      return finish({ error: (e && e.message) || String(e) })
    }
    if (typeof onChild === 'function') { try { onChild(child) } catch {} }
    const killTree = () => {
      if (!child || !child.pid) return
      if (IS_WIN) { try { spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true }) } catch {} ; return }
      try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch {} }
    }
    if (child.stdout) child.stdout.on('data', (d) => { stdout = cap(stdout, String(d), 'stdout') })
    if (child.stderr) child.stderr.on('data', (d) => { stderr = cap(stderr, String(d), 'stderr') })
    child.on('error', (e) => finish({ error: (e && e.message) || String(e) }))
    child.on('exit', (code, signal) => {
      exited = { code, signal }
      if (!graceTimer) graceTimer = setTimeout(() => finish(exited), STDIO_GRACE_MS)
    })
    child.on('close', (code, signal) => finish({ code, signal }))
    if (timeoutMs > 0) timer = setTimeout(() => { timedOut = true; killTree(); if (!graceTimer) graceTimer = setTimeout(() => finish(exited || { code: null, signal: 'SIGKILL' }), KILL_GRACE_MS) }, timeoutMs)
  })
}

// The end of a run's output (the lines people see when it failed): both streams
// together, blank lines dropped, the last maxLines lines, at most maxChars long.
// sanitize (for the conversation): no machine paths — stack-frame lines
//   (`    at …`) are dropped, the project folder becomes `.` and home becomes `~`.
function outputTail(res, { maxLines = 8, maxChars = 600, sanitize = false } = {}) {
  let lines = ((res.stderr || '') + '\n' + (res.stdout || '')).split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean)
  if (sanitize) {
    lines = lines.filter((l) => !/^\s+at\s/.test(l))
    const home = os.homedir()
    const cwd = res.cwd ? String(res.cwd).replace(/[\\/]+$/, '') : ''
    lines = lines.map((l) => {
      let t = l
      if (cwd) t = t.split(cwd).join('.')
      if (home) t = t.split(home).join('~')
      return t
    })
  }
  let out = lines.slice(-maxLines).join('\n')
  if (out.length > maxChars) out = '…' + out.slice(-maxChars)
  return out
}

module.exports = { runScriptTask, outputTail, DEFAULT_TIMEOUT_MS, OVERLONG_LINE }
