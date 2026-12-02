'use strict'

// The background service on Windows: a per-user scheduled task that starts at
// logon, runs as the person (their executor logins, proxy and home), hidden,
// with no time limit. Task Scheduler cannot do what launchd's KeepAlive does
// (start again after any exit, environment block, log files), so the task
// runs a small host (winservicehost.js) that starts the service, restarts it
// after it exits, appends its output to the log files and answers stop,
// restart and status requests on a per-user named pipe.
//
// The service definition is a JSON file with the same keys as the macOS job
// (Label, ProgramArguments, EnvironmentVariables, WorkingDirectory, KeepAlive,
// ThrottleInterval, StandardOutPath, StandardErrorPath), so the console
// upgrade and restart read it the way they read the job on macOS. The task
// XML is generated from it on every registration and never edited by hand.
//
// Registration uses schtasks /Create /XML with a UTF-16 (little-endian, BOM)
// file, the format schtasks itself exports. Only exit codes are read from
// schtasks: its messages are in the system language.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const net = require('node:net')
const { createHash } = require('node:crypto')
const { execFileSync, spawnSync } = require('node:child_process')

const SPEC_FILE = 'service.json'
const STOP_MESSAGE = 'sintbot:stop'
const THROTTLE_SECONDS = 15
const ENV_SPEC = 'SINTBOT_SERVICE_SPEC'
const ENV_HOST_PID = 'SINTBOT_SERVICE_HOST_PID'
const TASK_NS = 'http://schemas.microsoft.com/windows/2004/02/mit/task'

// Task names are machine-wide, so the person's name is part of it.
const validTaskName = name => typeof name === 'string' && name.length > 0 && name.length <= 200 &&
  name.trim() === name && !/[\\/:*?"<>|\x00-\x1f]/.test(name)

function currentUser(env = process.env) {
  if (env.USERNAME) return String(env.USERNAME)
  try { return os.userInfo().username } catch { return 'user' }
}
function defaultTaskName(env = process.env) {
  const user = currentUser(env).replace(/[\\/:*?"<>|\x00-\x1f]/g, '').trim() || 'user'
  return `SintBot (${user})`
}
// DOMAIN\user: the logon trigger and the principal name this person only
// (a standard user may not register a task for every logon). Windows itself
// is asked first: in an OpenSSH session USERDOMAIN reads WORKGROUP, a name
// the Task Scheduler cannot map to the account (seen on PC28, 12-02).
function whoami(env = process.env) {
  if (process.platform !== 'win32') return ''
  try {
    const r = spawnSync(path.win32.join(env.SystemRoot || env.SYSTEMROOT || env.windir || 'C:\\Windows', 'System32', 'whoami.exe'), [],
      { encoding: 'utf8', windowsHide: true, timeout: 10000 })
    const name = r.status === 0 ? String(r.stdout || '').trim() : ''
    // A name in the console code page (not UTF-8) comes back garbled: use the environment then.
    return /^[^\\\r\n]+\\[^\\\r\n]+$/.test(name) && !name.includes('\uFFFD') ? name : ''
  } catch { return '' }
}
function defaultUserId(env = process.env, { ask = env === process.env ? whoami : () => '' } = {}) {
  const asked = ask(env)
  if (asked) return asked
  const user = currentUser(env)
  return env.USERDOMAIN ? `${env.USERDOMAIN}\\${user}` : user
}

const systemExe = (name, env = process.env) =>
  path.win32.join(env.SystemRoot || env.SYSTEMROOT || env.windir || 'C:\\Windows', 'System32', name)

function xmlEsc(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// One argument for a Windows command line, read back the way node.exe (the C
// runtime, CommandLineToArgvW) splits it: quotes only when needed, a quote is
// \", backslashes are doubled only before a quote.
function winQuote(value) {
  const arg = String(value)
  if (arg !== '' && !/[\s"]/.test(arg)) return arg
  let out = '"'
  let slashes = 0
  for (const ch of arg) {
    if (ch === '\\') { slashes++; continue }
    if (ch === '"') { out += '\\'.repeat(slashes * 2 + 1) + '"'; slashes = 0; continue }
    out += '\\'.repeat(slashes) + ch
    slashes = 0
  }
  return out + '\\'.repeat(slashes * 2) + '"'
}

// Task Scheduler expands %NAME% in a task's command and arguments: a path
// holding such a pair would start something else, so it is refused.
function assertNoExpansion(values) {
  for (const value of values) {
    if (/%[^%\s]+%/.test(String(value))) {
      throw new Error(`A scheduled task cannot start a path containing %…%: ${value}`)
    }
  }
}

// The host lives in the same package as the entry it starts (bin/ → src/).
const hostScriptFor = entry => path.win32.join(path.win32.dirname(path.win32.dirname(entry)), 'src', 'winservicehost.js')
const taskXmlFile = specFile => specFile.replace(/\.json$/i, '') + '.task.xml'

// conhost --headless runs a console program without a window. 'direct' runs
// node.exe itself (a visible console window), for diagnosis.
function launch({ program, args, launcher = 'conhost', env = process.env }) {
  assertNoExpansion([program, ...args])
  if (launcher === 'direct') return { command: program, arguments: args.map(winQuote).join(' ') }
  if (launcher !== 'conhost') throw new Error(`Unknown launcher ${launcher}`)
  return { command: systemExe('conhost.exe', env), arguments: ['--headless', program, ...args].map(winQuote).join(' ') }
}

const repeatXml = interval => interval
  ? `      <Repetition>\r\n        <Interval>${interval}</Interval>\r\n        <StopAtDurationEnd>false</StopAtDurationEnd>\r\n      </Repetition>\r\n`
  : ''

// A task definition for this user: logon trigger (or none), interactive
// token, least privilege, hidden action, the given time limit.
function taskXml({ description, userId, command, args = '', workdir = '', logon = true, repeat = 'PT5M',
  timeLimit = 'PT0S', restartOnFailure = true }) {
  if (!userId) throw new Error('A scheduled task needs the user it runs as')
  const trigger = logon
    ? `  <Triggers>\r\n    <LogonTrigger>\r\n${repeatXml(repeat)}      <Enabled>true</Enabled>\r\n      <UserId>${xmlEsc(userId)}</UserId>\r\n    </LogonTrigger>\r\n  </Triggers>\r\n`
    : '  <Triggers />\r\n'
  const restart = restartOnFailure
    ? '    <RestartOnFailure>\r\n      <Interval>PT1M</Interval>\r\n      <Count>999</Count>\r\n    </RestartOnFailure>\r\n'
    : ''
  return '<?xml version="1.0" encoding="UTF-16"?>\r\n' +
    `<Task version="1.2" xmlns="${TASK_NS}">\r\n` +
    '  <RegistrationInfo>\r\n    <Author>SintBot</Author>\r\n' +
    `    <Description>${xmlEsc(description)}</Description>\r\n  </RegistrationInfo>\r\n` +
    trigger +
    '  <Principals>\r\n    <Principal id="Author">\r\n' +
    `      <UserId>${xmlEsc(userId)}</UserId>\r\n` +
    '      <LogonType>InteractiveToken</LogonType>\r\n      <RunLevel>LeastPrivilege</RunLevel>\r\n' +
    '    </Principal>\r\n  </Principals>\r\n' +
    '  <Settings>\r\n' +
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\r\n' +
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\r\n' +
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>\r\n' +
    '    <AllowHardTerminate>true</AllowHardTerminate>\r\n' +
    '    <StartWhenAvailable>false</StartWhenAvailable>\r\n' +
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>\r\n' +
    '    <IdleSettings>\r\n      <StopOnIdleEnd>false</StopOnIdleEnd>\r\n      <RestartOnIdle>false</RestartOnIdle>\r\n    </IdleSettings>\r\n' +
    '    <AllowStartOnDemand>true</AllowStartOnDemand>\r\n' +
    '    <Enabled>true</Enabled>\r\n' +
    '    <Hidden>false</Hidden>\r\n' +
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>\r\n' +
    '    <WakeToRun>false</WakeToRun>\r\n' +
    `    <ExecutionTimeLimit>${timeLimit}</ExecutionTimeLimit>\r\n` +
    '    <Priority>5</Priority>\r\n' +
    restart +
    '  </Settings>\r\n' +
    '  <Actions Context="Author">\r\n    <Exec>\r\n' +
    `      <Command>${xmlEsc(command)}</Command>\r\n` +
    (args ? `      <Arguments>${xmlEsc(args)}</Arguments>\r\n` : '') +
    (workdir ? `      <WorkingDirectory>${xmlEsc(workdir)}</WorkingDirectory>\r\n` : '') +
    '    </Exec>\r\n  </Actions>\r\n</Task>\r\n'
}

// schtasks /XML reads the file as UTF-16 little-endian with a byte-order mark.
const encodeTaskXml = text => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])

function serviceTaskXml(spec, { specFile, userId = defaultUserId(), env = process.env } = {}) {
  const args = spec?.ProgramArguments
  if (!Array.isArray(args) || args.length < 2 || !args.every(arg => typeof arg === 'string')) {
    throw new Error('The service definition has no program to start')
  }
  const action = launch({ program: args[0], args: [hostScriptFor(args[1]), specFile],
    launcher: spec.SintBotLauncher || 'conhost', env })
  return taskXml({ description: 'Runs SintBot in the background for this user and starts it again if it stops.',
    userId, command: action.command, args: action.arguments, workdir: spec.WorkingDirectory || '' })
}

// The console upgrade's switch runs as its own one-off task: ending the
// service task must not end the process that is replacing it.
function switchTaskXml({ nodeBin, entry, stateFile, workdir, userId = defaultUserId(), env = process.env }) {
  const action = launch({ program: nodeBin, args: [entry, 'upgrade-switch', '--state', stateFile], env })
  return taskXml({ description: 'Switches SintBot to a new version (started by a console upgrade).',
    userId, command: action.command, args: action.arguments, workdir: workdir || '',
    logon: false, timeLimit: 'PT2H', restartOnFailure: false })
}

function writeAtomic(file, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  try {
    fs.writeFileSync(tmp, data, { mode })
    fs.renameSync(tmp, file)
  } finally { fs.rmSync(tmp, { force: true }) }
}
const readSpec = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const renderSpec = spec => JSON.stringify(spec, null, 2) + '\n'
const writeSpec = (file, spec) => writeAtomic(file, renderSpec(spec))

// Environment variables are case-insensitive on Windows: a definition's PATH
// replaces the inherited Path instead of sitting next to it.
function mergeEnv(base, extra, platform = process.platform) {
  const out = { ...base }
  for (const [key, value] of Object.entries(extra || {})) {
    if (platform === 'win32') {
      for (const existing of Object.keys(out)) {
        if (existing !== key && existing.toLowerCase() === key.toLowerCase()) delete out[existing]
      }
    }
    out[key] = String(value)
  }
  return out
}
// PATH: the definition's directories first, then whatever the logon
// environment adds today (a tool installed later is still found).
function joinPath(first, live, platform = process.platform) {
  const delimiter = platform === 'win32' ? ';' : ':'
  const seen = new Set()
  const out = []
  for (const dir of [...String(first || '').split(delimiter), ...String(live || '').split(delimiter)]) {
    const key = platform === 'win32' ? dir.toLowerCase() : dir
    if (dir && !seen.has(key)) { seen.add(key); out.push(dir) }
  }
  return out.join(delimiter)
}
function envValue(env, name, platform = process.platform) {
  if (platform !== 'win32') return env[name]
  const key = Object.keys(env).find(k => k.toLowerCase() === name.toLowerCase())
  return key === undefined ? undefined : env[key]
}
function childEnv(spec, { base = process.env, specFile, hostPid = process.pid, platform = process.platform } = {}) {
  const extra = { ...(spec.EnvironmentVariables || {}) }
  const pathKey = Object.keys(extra).find(k => k.toUpperCase() === 'PATH')
  if (pathKey !== undefined) extra[pathKey] = joinPath(extra[pathKey], envValue(base, 'PATH', platform), platform)
  return mergeEnv(base, { ...extra, [ENV_SPEC]: specFile, [ENV_HOST_PID]: String(hostPid) }, platform)
}

// The host's control pipe: per task, so per user.
function controlPath(label, { platform = process.platform, dir = os.tmpdir() } = {}) {
  const id = createHash('sha256').update(String(label).toLowerCase()).digest('hex').slice(0, 24)
  return platform === 'win32' ? `\\\\.\\pipe\\sintbot-service-${id}` : path.join(dir, `sintbot-service-${id}.sock`)
}

// One request, one JSON line back. { ok:false, absent:true } when no host listens.
function hostRequest(label, message, { timeoutMs = 10_000, pipe = controlPath(label) } = {}) {
  return new Promise(resolve => {
    let buffer = ''
    let done = false
    const socket = net.connect(pipe)
    const finish = value => {
      if (done) return
      done = true
      clearTimeout(timer)
      socket.destroy()
      resolve(value)
    }
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs)
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(JSON.stringify(message) + '\n'))
    socket.on('data', chunk => {
      buffer += chunk
      const end = buffer.indexOf('\n')
      if (end < 0) return
      try { finish(JSON.parse(buffer.slice(0, end))) } catch { finish({ ok: false, error: 'unreadable reply' }) }
    })
    socket.on('error', error => finish({ ok: false, absent: ['ENOENT', 'ECONNREFUSED'].includes(error.code),
      error: error.code || error.message }))
    socket.on('close', () => finish({ ok: false, error: 'closed' }))
  })
}

// Synchronous form for the command line and the switch: a short node process
// makes the same request (self-contained: the package builder allows only
// literal requires).
const CLIENT = `const net = require('node:net')
const [pipe, message, timeout] = process.argv.slice(1)
let buffer = '', done = false
const finish = value => { if (done) return; done = true; process.stdout.write(JSON.stringify(value)); process.exit(0) }
setTimeout(() => finish({ ok: false, error: 'timeout' }), Number(timeout))
const socket = net.connect(pipe)
socket.setEncoding('utf8')
socket.on('connect', () => socket.write(message + '\\n'))
socket.on('data', chunk => {
  buffer += chunk
  const end = buffer.indexOf('\\n')
  if (end < 0) return
  try { finish(JSON.parse(buffer.slice(0, end))) } catch { finish({ ok: false, error: 'unreadable reply' }) }
})
socket.on('error', error => finish({ ok: false, absent: ['ENOENT', 'ECONNREFUSED'].includes(error.code), error: error.code || error.message }))
socket.on('close', () => finish({ ok: false, error: 'closed' }))`
function hostRequestSync(label, message, { timeoutMs = 10_000, pipe = controlPath(label), execPath = process.execPath,
  spawn = spawnSync } = {}) {
  const out = spawn(execPath, ['-e', CLIENT, pipe, JSON.stringify(message), String(timeoutMs)],
    { encoding: 'utf8', timeout: timeoutMs + 15_000, windowsHide: true })
  try { return JSON.parse(out.stdout) } catch {
    return { ok: false, error: String(out.error?.message || out.stderr || 'no reply').trim().slice(0, 300) }
  }
}

function run(bin, args, opts = {}) {
  try {
    return { ok: true, out: execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...opts }) }
  } catch (e) {
    return { ok: false, out: String(e.stdout || ''), err: String(e.stderr || e.message || e).trim(), code: e.status }
  }
}

function schtasks(args, { runCommand = run, env = process.env } = {}) {
  const r = runCommand(systemExe('schtasks.exe', env), args)
  return { ...r, cmd: ['schtasks', ...args].join(' ') }
}
const taskExists = (label, opts) => schtasks(['/Query', '/TN', label], opts).ok

// Register the task from the definition and start it. → { status, stderr, steps }
function bootstrap(specFile, { runCommand = run, env = process.env, userId = defaultUserId(env) } = {}) {
  const steps = []
  let spec
  try {
    spec = readSpec(specFile)
    if (!validTaskName(spec.Label)) throw new Error('The service definition has no valid task name')
    writeAtomic(taskXmlFile(specFile), encodeTaskXml(serviceTaskXml(spec, { specFile, userId, env })))
  } catch (error) {
    steps.push({ cmd: 'write task definition', ok: false, err: error.message })
    return { status: 1, stderr: error.message, steps }
  }
  for (const args of [['/Create', '/TN', spec.Label, '/XML', taskXmlFile(specFile), '/F'], ['/Run', '/I', '/TN', spec.Label]]) {
    const r = schtasks(args, { runCommand, env })
    steps.push({ cmd: r.cmd, ok: r.ok, err: r.ok ? '' : r.err })
    if (!r.ok) return { status: r.code || 1, stderr: r.err || `${r.cmd} failed`, steps }
  }
  return { status: 0, stderr: '', steps }
}

// Stop the host (it stops the service the way a launchd job is stopped: a
// stop request, then a forced stop after its grace period), end and remove
// the task so nothing starts the previous version meanwhile. The definition
// file stays. → { status, stderr, steps }
function bootout(label, { runCommand = run, env = process.env, request = hostRequestSync, stopTimeoutMs = 75_000 } = {}) {
  const steps = []
  const stopped = request(label, { cmd: 'stop' }, { timeoutMs: stopTimeoutMs })
  steps.push({ cmd: 'stop the service host', ok: !!(stopped.ok || stopped.absent),
    err: stopped.ok || stopped.absent ? '' : String(stopped.error || 'no reply') })
  if (!taskExists(label, { runCommand, env })) return { status: 0, stderr: '', steps }
  const end = schtasks(['/End', '/TN', label], { runCommand, env })
  steps.push({ cmd: end.cmd, ok: true, err: end.ok ? '' : end.err })
  const del = schtasks(['/Delete', '/TN', label, '/F'], { runCommand, env })
  steps.push({ cmd: del.cmd, ok: del.ok, err: del.ok ? '' : del.err })
  return { status: del.ok ? 0 : (del.code || 1), stderr: del.ok ? '' : del.err, steps }
}

// The host's process id while it runs, else 0.
function hostPid(label, { request = hostRequestSync } = {}) {
  const r = request(label, { cmd: 'status' }, { timeoutMs: 5_000 })
  return r.ok && Number.isSafeInteger(r.hostPid) ? r.hostPid : 0
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

// A forced stop leaves the writer lock file behind; a lock whose holder is
// gone is released.
function lockReleased(lockFile, { isAlive = alive } = {}) {
  let text
  try { text = fs.readFileSync(lockFile, 'utf8') } catch (error) { return error.code === 'ENOENT' }
  const pid = Number.parseInt(String(text).trim(), 10)
  return !isAlive(pid)
}

// Start the console upgrade's switch outside the service task. The process id
// is not known here: the switch records its own.
function startSwitchTask({ label, entry, stateFile, nodeBin = process.execPath, runCommand = run, env = process.env,
  userId = defaultUserId(env) }) {
  if (!validTaskName(label)) throw new Error('The service task name is invalid')
  const name = `${label} upgrade`
  const xmlFile = path.join(path.dirname(stateFile), 'upgrades', 'switch.task.xml')
  writeAtomic(xmlFile, encodeTaskXml(switchTaskXml({ nodeBin, entry, stateFile, userId, env,
    workdir: path.dirname(stateFile) })))
  for (const args of [['/Create', '/TN', name, '/XML', xmlFile, '/F'], ['/Run', '/I', '/TN', name]]) {
    const r = schtasks(args, { runCommand, env })
    if (!r.ok) throw new Error(`${r.cmd}: ${r.err || 'failed'}`)
  }
  return null
}

module.exports = { SPEC_FILE, STOP_MESSAGE, THROTTLE_SECONDS, ENV_SPEC, ENV_HOST_PID, validTaskName, defaultTaskName,
  defaultUserId, systemExe, xmlEsc, winQuote, assertNoExpansion, hostScriptFor, taskXmlFile, taskXml, encodeTaskXml,
  serviceTaskXml, switchTaskXml, readSpec, renderSpec, writeSpec, writeAtomic, mergeEnv, joinPath, childEnv,
  controlPath, hostRequest, hostRequestSync, run, schtasks, taskExists, bootstrap, bootout, hostPid, alive,
  lockReleased, startSwitchTask }
