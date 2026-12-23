'use strict'

// Detached switch process started by the console upgrade. It runs outside the
// service's process group, so stopping the launchd job does not stop it. The
// steps are those of the deploy scripts: stop the job, wait for the writer
// lock, prove the journals unchanged, back up data and plist, preflight the
// new entry with the job's environment, replace only the entry in the plist,
// start the job and wait for every group to connect. Any failure restores the
// original plist bytes and restarts the previous version.
// On Windows the job is the service task and the plist its JSON definition
// (same keys); the switch runs as a one-off task of its own (windowsSystem).
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync, spawnSync } = require('node:child_process')
const { isDeepStrictEqual } = require('node:util')
const { atomicWriteJSON } = require('./core/store')
const { journalHashes, readPlist } = require('./c2updater')
const { HEAL_LOG } = require('./runnerinstall')
// Loaded with the switch: it runs from the previous version's folder, which may be gone by the time it ends.
const { parkedJobFiles } = require('./macservice')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// Whether the service log since the start shows an executor install still
// going: its last install line is one that begins an install.
function installing(text) {
  const last = re => { let at = -1; for (const m of text.matchAll(new RegExp(re.source, 'g'))) at = m.index; return at }
  return last(HEAL_LOG.begins) > last(HEAL_LOG.ends)
}

// Whether every executor the log shows an install for ended installed, each by
// its last install: one that failed stays failed when the other one installs
// after it; one installed on a later try counts as installed.
function installsOk(text) {
  const last = new Map()
  for (const m of text.matchAll(new RegExp(HEAL_LOG.ends.source, 'g'))) last.set(m[0].split(' ')[0], m[0])
  return last.size > 0 && [...last.values()].every(line => /^(?:claude|codex) installed: $/.test(line))
}

function readLogSince(file, offset) {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const size = fs.fstatSync(fd).size
      if (size <= offset) return ''
      const buffer = Buffer.alloc(Math.min(size - offset, 4 * 1024 * 1024))
      fs.readSync(fd, buffer, 0, buffer.length, offset)
      return buffer.toString('utf8')
    } finally { fs.closeSync(fd) }
  } catch { return '' }
}

// Windows: stop = the host stops the service (request, then forced after its
// grace period) and the task is ended and removed; start = register the task
// from the definition and run it. A forced stop leaves the writer lock file,
// so a lock whose holder is gone counts as released.
function windowsSystem({ win = require('./winservice'), env = process.env } = {}) {
  const run = (file, args, options = {}) => spawnSync(file, args, { encoding: 'utf8', timeout: 60_000, windowsHide: true, ...options })
  return {
    bootout: label => win.bootout(label),
    bootstrap: file => win.bootstrap(file),
    jobPid: label => win.hostPid(label),
    alive: pid => win.alive(pid),
    readPlist: file => readPlist(file, { platform: 'win32' }),
    writePlist: (file, value) => win.writeSpec(file, value),
    backupData: (dataDir, file) => {
      const base = path.basename(dataDir)
      const out = run(win.systemExe('tar.exe', env), ['-czf', file, '--exclude', `${base}/upgrades`, '-C', path.dirname(dataDir), base])
      if (out.status !== 0) throw new Error(`data backup failed: ${(out.stderr || out.error?.message || '').trim().slice(0, 200)}`)
    },
    preflight: (spec, entry) => {
      const merged = win.mergeEnv(env, spec.EnvironmentVariables || {}, 'win32')
      const args = [entry, ...spec.ProgramArguments.slice(2), '--preflight']
      return run(spec.ProgramArguments[0], args, { env: merged, cwd: spec.WorkingDirectory || os.homedir(), timeout: 180_000 })
    },
    logSize: file => { try { return fs.statSync(file).size } catch { return 0 } },
    logSince: readLogSince,
    lockReleased: lockFile => win.lockReleased(lockFile),
    backupName: 'service.json',
    recordHelperPid: true,
  }
}

function defaultSystem(platform = process.platform) {
  if (platform === 'win32') return windowsSystem()
  const uid = process.getuid()
  const run = (file, args, options = {}) => spawnSync(file, args, { encoding: 'utf8', timeout: 60_000, ...options })
  return {
    bootout: label => run('/bin/launchctl', ['bootout', `gui/${uid}/${label}`]),
    bootstrap: plist => run('/bin/launchctl', ['bootstrap', `gui/${uid}`, plist]),
    jobPid: label => {
      const out = run('/bin/launchctl', ['print', `gui/${uid}/${label}`])
      if (out.status !== 0) return null
      const match = /^\s*pid = (\d+)\s*$/m.exec(out.stdout || '')
      return match ? Number(match[1]) : 0
    },
    alive: pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } },
    readPlist: file => readPlist(file),
    // Where a stop (the terminal's or the desktop app's) sets the job file aside.
    parkedPlists: label => Object.values(parkedJobFiles(os.homedir(), label)).filter(Boolean),
    writePlist: (file, value) => {
      const json = `${file}.upgrade.json`, tmp = `${file}.upgrade.tmp`
      fs.writeFileSync(json, JSON.stringify(value), { mode: 0o600 })
      try {
        execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', tmp, json], { timeout: 10_000 })
        fs.chmodSync(tmp, 0o600)
        execFileSync('/usr/bin/plutil', ['-lint', tmp], { timeout: 10_000, stdio: 'ignore' })
        fs.renameSync(tmp, file)
      } finally { fs.rmSync(json, { force: true }); fs.rmSync(tmp, { force: true }) }
    },
    backupData: (dataDir, file) => {
      const base = path.basename(dataDir)
      const out = run('/usr/bin/tar', ['-czf', file, '--exclude', `${base}/upgrades`, '-C', path.dirname(dataDir), base])
      if (out.status !== 0) throw new Error(`data backup failed: ${(out.stderr || '').trim().slice(0, 200)}`)
      fs.chmodSync(file, 0o600)
    },
    preflight: (spec, entry) => {
      const env = { HOME: process.env.HOME, USER: process.env.USER, ...(spec.EnvironmentVariables || {}) }
      const args = [entry, ...spec.ProgramArguments.slice(2), '--preflight']
      return run(spec.ProgramArguments[0], args, { env, cwd: '/', timeout: 180_000 })
    },
    logSize: file => { try { return fs.statSync(file).size } catch { return 0 } },
    logSince: (file, offset) => {
      try {
        const fd = fs.openSync(file, 'r')
        try {
          const size = fs.fstatSync(fd).size
          if (size <= offset) return ''
          const buffer = Buffer.alloc(Math.min(size - offset, 4 * 1024 * 1024))
          fs.readSync(fd, buffer, 0, buffer.length, offset)
          return buffer.toString('utf8')
        } finally { fs.closeSync(fd) }
      } catch { return '' }
    },
  }
}

// installTimeoutMs: an executor a started version installs again (it went
// missing; src/runnerinstall.js) is a phase of its own, outside the wait for the
// groups, which starts again when the install ends. Its own limit covers both
// executors one after the other, each within npm's 15 minutes, and choosing
// the registry first.
async function runUpgradeSwitch({ stateFile, system = defaultSystem(), hashJournals = journalHashes,
  now = Date.now, wait = sleep, stopTimeoutMs = 60_000, connectTimeoutMs = 90_000,
  installTimeoutMs = 35 * 60_000, pollMs = 500 } = {}) {
  const read = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  const state = read()
  const job = state.job
  if (job?.state !== 'switching' || typeof job.label !== 'string' || typeof job.plist !== 'string' ||
      typeof job.oldEntry !== 'string' || typeof job.newEntry !== 'string' ||
      typeof job.dataDir !== 'string' || typeof job.backupDir !== 'string') {
    throw new Error('No switching upgrade job to run')
  }
  const steps = []
  const write = (patch, message) => {
    const latest = read()
    if (latest.job?.id !== job.id) throw new Error('The upgrade job changed during the switch')
    latest.job = { ...latest.job, ...patch, ...(message ? { message } : {}), steps: [...steps], updatedAt: now() }
    atomicWriteJSON(stateFile, latest, { mode: 0o600 })
    return latest.job
  }
  const step = (name, ok = true, detail = '') => {
    steps.push({ at: now(), step: name, ok, ...(detail ? { detail: String(detail).slice(0, 300) } : {}) })
    try { write({}) } catch {}
  }
  // The switch task's own process id (Windows): the service checks it to tell
  // a switch still running from one that was interrupted.
  if (system.recordHelperPid === true) write({ helperPid: process.pid })
  const lockFile = path.join(job.dataDir, 'daemon.lock')
  const lockReleased = typeof system.lockReleased === 'function'
    ? () => system.lockReleased(lockFile) : () => !fs.existsSync(lockFile)
  const until = async (predicate, ms) => {
    const end = now() + ms
    while (now() < end) { if (await predicate()) return true; await wait(pollMs) }
    return !!(await predicate())
  }
  const stopped = () => until(() => {
    const pid = system.jobPid(job.label)
    return (pid === null || pid === 0) && !system.alive(job.servicePid) && lockReleased()
  }, stopTimeoutMs)
  const ready = (text, expectDone) => {
    if (/ held \(|multi-group failure|startup cleanup was not confirmed/.test(text)) return false
    if (job.expectedGroups > 0 &&
        text.includes(`SintBot Feishu ingress connected for ${job.expectedGroups} groups`)) return true
    try { return expectDone && read().job?.state === 'done' } catch { return false }
  }
  // → true once every group is connected; false when the wait for the groups
  // ran out; 'install' when an executor install ran out of its own time. An
  // install's start and end are recorded as steps: the console shows them.
  const connected = async (offset, expectDone) => {
    let end = now() + connectTimeoutMs, installEnd = 0, inInstall = false
    for (;;) {
      const text = system.logSince(job.logFile, offset)
      if (ready(text, expectDone)) return true
      const busy = installing(text)
      if (busy !== inInstall) {
        inInstall = busy
        if (busy) step('executor install')
        else step('executor installed', installsOk(text))
      }
      if (busy) {
        if (!installEnd) installEnd = now() + installTimeoutMs
        if (now() >= installEnd) return 'install'
        end = now() + connectTimeoutMs
      }
      if (now() >= end) return false
      await wait(pollMs)
    }
  }

  fs.mkdirSync(job.backupDir, { recursive: true, mode: 0o700 })
  const original = fs.readFileSync(job.plist)
  fs.writeFileSync(path.join(job.backupDir, system.backupName || 'service.plist'), original, { mode: 0o600 })
  const spec = system.readPlist(job.plist)
  if (spec.Label !== job.label || spec.ProgramArguments?.[1] !== job.oldEntry) {
    write({ state: 'failed' }, '服务配置和发起升级时不一致，没有切换')
    return 'failed'
  }

  // The service definition is removed when the service is uninstalled. A
  // switch still in flight must then leave it removed: found on Windows,
  // where the rollback registered the service again after an uninstall.
  // On macOS a stop sets the file aside instead (macservice.js): then the
  // service was stopped, not removed, and starting it again runs the entry that
  // file names. A file there naming neither entry is not this service's; the
  // new entry first, as only this switch can have set one aside that names it.
  const removed = () => !fs.existsSync(job.plist)
  const setAsideRuns = () => {
    const entries = []
    try {
      for (const file of typeof system.parkedPlists === 'function' ? system.parkedPlists(job.label) : []) {
        try { if (fs.existsSync(file)) entries.push(system.readPlist(file)?.ProgramArguments?.[1]) } catch {}
      }
    } catch {}
    return entries.includes(job.newEntry) ? job.to : entries.includes(job.oldEntry) ? job.from : ''
  }
  function abandon() {
    const runs = setAsideRuns()
    if (runs) {
      step('service stopped during the switch', false)
      write({ state: 'failed', finishedAt: now() }, `后台服务在升级过程中被停止，升级已停止，没有再启动它；再启动时运行的是 v${runs}`)
      return 'failed'
    }
    step('service removed during the switch', false)
    write({ state: 'failed', finishedAt: now() }, '后台服务在升级过程中被移除，升级已停止，没有重新安装服务')
    return 'failed'
  }

  // Restore the exact original plist and start the previous version.
  async function rollback(reason) {
    if (removed()) return abandon()
    step('rollback', true, reason)
    system.bootout(job.label)
    await stopped()
    if (removed()) return abandon()
    fs.writeFileSync(job.plist, original, { mode: 0o600 })
    const offset = system.logSize(job.logFile)
    const started = system.bootstrap(job.plist)
    const back = started.status === 0 && await connected(offset, false) === true
    if (!back && removed()) return abandon() // stopped or uninstalled while it came back
    step('previous version started', back)
    write({ state: back ? 'rolled-back' : 'failed', finishedAt: now() }, back
      ? `没有切换到 v${job.to}：${reason}；已换回 v${job.from}`
      : `没有切换到 v${job.to}：${reason}；换回 v${job.from} 后服务没有连上，请手动检查`)
    return back ? 'rolled-back' : 'failed'
  }

  const out = system.bootout(job.label)
  step('stop service', out.status === 0, out.stderr)
  if (!await stopped()) return rollback('旧服务没有在规定时间内停止')
  if (!isDeepStrictEqual(hashJournals(job.dataDir), job.journals)) {
    // A journal changed after the idle check: never switch on top of it.
    return rollback('停止过程中群记录发生了变化')
  }
  step('journals unchanged')
  try { system.backupData(job.dataDir, path.join(job.backupDir, 'data.tgz')); step('data backed up') }
  catch (error) { return rollback(error.message) }
  const check = system.preflight(spec, job.newEntry)
  step('new version preflight', check.status === 0, (check.stderr || '').trim().split('\n').pop())
  if (check.status !== 0) return rollback('新版本预检没有通过')
  const next = { ...spec, ProgramArguments: [...spec.ProgramArguments] }
  next.ProgramArguments[1] = job.newEntry
  if (removed()) return abandon()
  try {
    system.writePlist(job.plist, next)
    const written = system.readPlist(job.plist)
    const expected = { ...spec, ProgramArguments: next.ProgramArguments }
    if (!isDeepStrictEqual(written, expected)) throw new Error('rewritten service configuration differs')
    step('service entry replaced')
  } catch (error) { return rollback(error.message) }
  const offset = system.logSize(job.logFile)
  const started = system.bootstrap(job.plist)
  step('start new version', started.status === 0, started.stderr)
  const up = started.status === 0 ? await connected(offset, true) : false
  if (up === 'install') return rollback(`新版本补装执行器 ${Math.round(installTimeoutMs / 60_000)} 分钟还没装好`)
  if (up !== true) return rollback(`新版本启动后没有在 ${Math.round(connectTimeoutMs / 1000)} 秒内连上全部群`)
  const latest = read().job
  if (latest?.state !== 'done') write({ state: 'done', finishedAt: now() }, `已升级到 v${job.to}`)
  else write({})
  return 'done'
}

module.exports = { runUpgradeSwitch, defaultSystem, windowsSystem, installing, installsOk }
