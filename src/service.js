// `sbot service` —— 把 `sbot start` 装成常驻服务:崩溃自动拉起、登录(或开机)自启。
//
// 平台:macOS = launchd LaunchAgent(GUI 域,随用户登录起)· Linux = systemd --user ·
// Windows = 本人的计划任务(登录时起、无窗口、不限时),任务里由一个小托管进程(winservicehost.js)
// 负责环境变量、日志、退出后再起与停止请求 —— 计划任务本身做不到 launchd 的 KeepAlive(src/winservice.js)。
//
// 结构:单元文件全由纯函数生成(可单测、`--dry-run` 原样打印);真正动系统的只有 install /
// uninstall / restart / status 里那几行 launchctl / systemctl / schtasks,出错如实报、不吞。
//
// ⚠ 服务里跑的是**当前这份** node 与 sbot 入口的绝对路径,并且显式带 `--config <绝对路径>` ——
//   常驻进程的 cwd 与 PATH 都不是装的人那一刻的 shell,靠「从当前目录找配置」或「PATH 里找 node」
//   在常驻环境里会静默找错 / 找不到。
// ⚠ node 路径不能直接用 process.execPath:Homebrew 下它是带版本号的 Cellar 路径
//   (/opt/homebrew/Cellar/node/26.0.0/bin/node),升级 node 后旧目录被删,服务就再也起不来 ⇒
//   换成指向同一个可执行文件、但不带版本号的路径(stableNodeBin);找不到就照用并提醒。
// ⚠ 服务进程拿不到装的人 shell 里的环境变量:配置里 `env:VAR` 引用的 key 在终端里解析得到,
//   到了 launchd / systemd 里就是空的 ⇒ install 时点名;`--pass-env` 才把值写进单元文件(权限 600)。
// ⚠ PATH 取装的那一刻的 shell PATH,并把 node / claude / codex 所在目录排在最前:agent 要 spawn
//   `claude` / `codex`,launchd 给的默认 PATH 只有 /usr/bin:/bin,nvm / homebrew 装的都找不到。

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync, execFile } = require('node:child_process')

const LABEL = 'com.sbot.daemon'      // launchd 标签(与早期手写 plist 同名 ⇒ 装新版直接替换旧的)
const UNIT = 'sbot.service'          // systemd --user 单元名
const win = () => require('./winservice')

function xmlEsc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// systemd ExecStart 的单个参数:含空白 / 引号 / 反斜杠 / $ / % 才加双引号并转义
function sdQuote(s) {
  s = String(s)
  if (!/[\s"'\\$%;]/.test(s) && s !== '') return s
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '$$$$').replace(/%/g, '%%') + '"'
}

// PATH:优先目录在前,其后是现有 PATH,去重去空
function buildPath(firstDirs, existing, delimiter = ':') {
  const out = []
  for (const d of [...firstDirs, ...String(existing || '').split(delimiter)]) {
    if (d && !out.includes(d)) out.push(d)
  }
  return out.join(delimiter)
}

// 路径里带版本号的(Homebrew Cellar / nvm / volta / fnm / asdf / n,或任何 x.y.z 目录段):
// 换版本后这个路径就不在了
function versionedPath(p) {
  if (/^[A-Za-z]:\\/.test(String(p))) p = String(p).replace(/\\/g, '/') // Windows 路径按 / 比
  return /\/Cellar\/|\/\.nvm\/versions\/|\/\.volta\/tools\/image\/|\/fnm\/node-versions\/|\/\.asdf\/installs\/|\/n\/versions\//.test(String(p))
    || /\/[^/]*\d+\.\d+\.\d+[^/]*\//.test(String(p))
}

// 给服务用的 node 路径:与 execPath 是同一个可执行文件、但不带版本号。候选 = PATH 上的 node,
// 以及 Homebrew 的 <prefix>/bin/node 与 <prefix>/opt/<formula>/bin/node(升级后会跟着指向新版)。
// → { bin, warn? };哪个都对不上就照用 execPath 并给一句提醒。
function stableNodeBin({ execPath, candidates = [], exists = fs.existsSync, realpath = fs.realpathSync }) {
  if (!versionedPath(execPath)) return { bin: execPath }
  const real = (p) => { try { return realpath(p) } catch { return null } }
  const target = real(execPath) || execPath
  const m = String(execPath).match(/^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/)
  const brew = m ? [path.posix.join(m[1], 'bin', 'node'), path.posix.join(m[1], 'opt', m[2], 'bin', 'node')] : [] // Homebrew 路径总是 POSIX
  for (const c of [...candidates, ...brew]) {
    if (c && exists(c) && !versionedPath(c) && real(c) === target) return { bin: c }
  }
  return { bin: execPath, warn: `node 的路径带版本号(${execPath}),换 node 版本后要重跑 sintbot service install` }
}

// 配置里所有 `env:VAR` 引用的变量名(去重,按出现顺序)。下划线开头的键是说明 / 示例(`_slack_example` 这类),
// 运行时不读,不算
function envRefs(obj, out = []) {
  if (typeof obj === 'string') {
    const m = obj.match(/^env:([A-Za-z_][A-Za-z0-9_]*)$/)
    if (m && !out.includes(m[1])) out.push(m[1])
  } else if (Array.isArray(obj)) obj.forEach((v) => envRefs(v, out))
  else if (obj && typeof obj === 'object') for (const [k, v] of Object.entries(obj)) { if (!k.startsWith('_')) envRefs(v, out) }
  return out
}

// 服务托管标记:守护进程据此知道「退出了会被 launchd / systemd 拉起」—— 还没接平台时只开控制台,
// 第一次接上平台就自己退出、重启后连上(bin/sbot.js cmdStart)。前台跑的 sintbot start 没有它
const SUPERVISED_ENV = 'SBOT_SUPERVISED'

// 服务的全部事实(纯数据):各平台单元文件都从这里生成。env = 额外写进单元文件的环境变量(--pass-env)
function serviceSpec({ nodeBin, sbotBin, configPath, uiHost, home, pathEnv, env = {} }) {
  const args = [sbotBin, 'start', '--ui', '--no-open']
  if (uiHost) args.push('--ui-host', uiHost)
  if (configPath) args.push('--config', configPath)
  const workdir = configPath ? path.dirname(configPath) : path.join(home, '.sbot')
  const logDir = path.join(home, '.sbot', 'logs')
  return { nodeBin, args, workdir, logDir, pathEnv, env, outLog: path.join(logDir, 'out.log'), errLog: path.join(logDir, 'err.log') }
}

function launchdPlist(spec) {
  const arr = [spec.nodeBin, ...spec.args].map((a) => `    <string>${xmlEsc(a)}</string>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${arr}
  </array>
  <key>WorkingDirectory</key><string>${xmlEsc(spec.workdir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xmlEsc(spec.pathEnv)}</string>
${Object.entries(spec.env || {}).map(([k, v]) => `    <key>${xmlEsc(k)}</key><string>${xmlEsc(v)}</string>\n`).join('')}    <key>${SUPERVISED_ENV}</key><string>1</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>StandardOutPath</key><string>${xmlEsc(spec.outLog)}</string>
  <key>StandardErrorPath</key><string>${xmlEsc(spec.errLog)}</string>
</dict>
</plist>
`
}

function systemdUnit(spec) {
  return `[Unit]
Description=SintBot daemon (group chat -> headless Claude Code)
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${[spec.nodeBin, ...spec.args].map(sdQuote).join(' ')}
WorkingDirectory=${sdQuote(spec.workdir)}
Environment=${sdQuote('PATH=' + spec.pathEnv)}
${Object.entries(spec.env || {}).map(([k, v]) => `Environment=${sdQuote(k + '=' + v)}\n`).join('')}Environment=${SUPERVISED_ENV}=1
Restart=always
RestartSec=15
KillSignal=SIGTERM
TimeoutStopSec=30
StandardOutput=append:${spec.outLog}
StandardError=append:${spec.errLog}

[Install]
WantedBy=default.target
`
}

// Windows 的服务定义:与 launchd 任务同名的键(升级切换、控制台重启按同一套读),
// 任务名带用户名(计划任务名全机唯一)
function windowsDefinition(spec, { label = win().defaultTaskName() } = {}) {
  return {
    Label: label,
    ProgramArguments: [spec.nodeBin, ...spec.args],
    WorkingDirectory: spec.workdir,
    EnvironmentVariables: { PATH: spec.pathEnv, ...(spec.env || {}), [SUPERVISED_ENV]: '1' },
    RunAtLoad: true,
    KeepAlive: true,
    ThrottleInterval: 15,
    StandardOutPath: spec.outLog,
    StandardErrorPath: spec.errLog,
  }
}

function unitPath(platform, home) {
  if (platform === 'darwin') return path.join(home, 'Library', 'LaunchAgents', LABEL + '.plist')
  if (platform === 'linux') return path.join(home, '.config', 'systemd', 'user', UNIT)
  if (platform === 'win32') return path.join(home, '.sbot', 'service', win().SPEC_FILE)
  return null
}

function render(platform, spec, opts = {}) {
  if (platform === 'darwin') return launchdPlist(spec)
  if (platform === 'linux') return systemdUnit(spec)
  if (platform === 'win32') return win().renderSpec(windowsDefinition(spec, opts))
  return null
}

// Windows 手动托管(NSSM / pm2)的现成命令;自动安装见 install(win32)
function windowsHint(spec) {
  const cmd = [spec.nodeBin, ...spec.args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')
  return [
    'Windows 上请用托管器把下面这条命令装成服务(任选其一,详见 https://github.com/sintlab/sintbot/blob/main/docs/zh-CN/install.md):',
    '',
    `  命令:${cmd}`,
    '',
    '  · NSSM:nssm install SintBot ' + `"${spec.nodeBin}" ` + spec.args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' '),
    `          nssm set SintBot AppDirectory "${spec.workdir}"`,
    '          nssm start SintBot',
    '  · pm2: pm2 start ' + `"${spec.args[0]}" --name sbot -- ` + spec.args.slice(1).join(' ') + ' && pm2 save',
  ].join('\n')
}

function run(bin, args, opts = {}) {
  try { return { ok: true, out: execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }) } }
  catch (e) { return { ok: false, out: String(e.stdout || ''), err: String(e.stderr || e.message || e).trim(), code: e.status } }
}

const uid = () => (typeof process.getuid === 'function' ? process.getuid() : 0)

// launchctl bootout may return before the old job has fully left the GUI domain.
// Keep the wait synchronous and strictly bounded: service install is a CLI action,
// and a failed unload must never race straight into bootstrap.
function sleepSync(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// A bootout of a job that is not loaded says "Boot-out failed: 3: No such process"
// (macOS 26); `launchctl print` of one says "Could not find service".
function launchdServiceMissing(message) {
  return /could not find service|service[^\n]*not found|no such service|not found in domain|no such process/i.test(String(message || ''))
}

function launchdBootstrapRace(result) {
  return result && (result.code === 5 || /bootstrap failed:\s*5|input\/output error/i.test(String(result.err || '')))
}

// { ok:true, waitedMs } when unloaded; otherwise a bounded, actionable failure.
function waitForLaunchdUnload(target, { runCommand = run, wait = sleepSync, timeoutMs = 2000, intervalMs = 100 } = {}) {
  const tries = Math.floor(Math.max(0, timeoutMs) / Math.max(1, intervalMs)) + 1
  for (let i = 0; i < tries; i++) {
    const r = runCommand('launchctl', ['print', target])
    if (!r.ok) {
      if (launchdServiceMissing(r.err)) return { ok: true, waitedMs: i * intervalMs }
      return { ok: false, waitedMs: i * intervalMs, err: r.err || 'launchctl print failed, so the job state is unknown' }
    }
    if (i < tries - 1) wait(intervalMs)
  }
  return { ok: false, waitedMs: (tries - 1) * intervalMs, err: `launchd did not unload the job within ${timeoutMs} ms; it was not loaded again` }
}

// Unloads the job when it is loaded, waits until it has left the GUI domain,
// then loads the file. → steps [{ cmd, ok, err }], ending at the first failure.
// Also the macOS service command's (src/macservice.js), for its own label.
function launchdReload({ label, file, runCommand = run, wait = sleepSync, timeoutMs = 2000, intervalMs = 100, domain = `gui/${uid()}` }) {
  const steps = []
  const target = `${domain}/${label}`
  const bootoutArgs = ['bootout', target]
  const out = runCommand('launchctl', bootoutArgs)
  const absentBefore = !out.ok && launchdServiceMissing(out.err)
  steps.push({ cmd: ['launchctl', ...bootoutArgs].join(' '), ok: out.ok || absentBefore, err: out.ok || absentBefore ? '' : out.err })
  // A missing job is normal on first install; any other bootout failure is not.
  if (!out.ok && !absentBefore) return steps
  const unloaded = waitForLaunchdUnload(target, { runCommand, wait, timeoutMs, intervalMs })
  steps.push({ cmd: 'launchctl wait for bootout', ok: unloaded.ok, err: unloaded.ok ? '' : unloaded.err })
  if (!unloaded.ok) return steps

  const bootstrapArgs = ['bootstrap', domain, file]
  const first = runCommand('launchctl', bootstrapArgs)
  if (first.ok) steps.push({ cmd: ['launchctl', ...bootstrapArgs].join(' '), ok: true, err: '' })
  else if (launchdBootstrapRace(first)) {
    // A race may report EIO even though launchd accepted the job. Since the
    // previous job was confirmed absent, a now-loaded job is the new one.
    const after = runCommand('launchctl', ['print', target])
    if (after.ok) steps.push({ cmd: ['launchctl', ...bootstrapArgs].join(' '), ok: true, err: '' })
    else if (launchdServiceMissing(after.err)) {
      wait(100)
      const retry = runCommand('launchctl', bootstrapArgs)
      if (retry.ok) steps.push({ cmd: ['launchctl', ...bootstrapArgs].join(' '), ok: true, err: '' })
      else {
        const afterRetry = runCommand('launchctl', ['print', target])
        const loaded = afterRetry.ok
        steps.push({ cmd: ['launchctl', ...bootstrapArgs].join(' '), ok: loaded, err: loaded ? '' : retry.err })
      }
    } else steps.push({ cmd: ['launchctl', ...bootstrapArgs].join(' '), ok: false, err: after.err || first.err })
  } else steps.push({ cmd: ['launchctl', ...bootstrapArgs].join(' '), ok: false, err: first.err })
  return steps
}

// Windows:任务名记在服务定义里(读不到就按当前用户推)
function windowsLabel(file) {
  try { return win().readSpec(file).Label } catch { return win().defaultTaskName() }
}

// Windows 状态:任务是否注册(schtasks 退出码)+ 托管进程报告的服务 pid(控制管道);不读 schtasks 的文字(随系统语言)
function windowsStatus({ file, installed, runCommand = win().run, request = win().hostRequestSync }) {
  const label = windowsLabel(file)
  const loaded = win().taskExists(label, { runCommand })
  const host = request(label, { cmd: 'status' }, { timeoutMs: 5000 })
  const pid = host.ok && Number.isSafeInteger(host.childPid) ? host.childPid : null
  return { installed, loaded, running: !!pid, pid, state: host.ok ? (pid ? 'running' : 'waiting') : (loaded ? 'stopped' : ''),
    file, label, hostPid: host.ok ? host.hostPid : null }
}

// 状态(只读):{ installed, running, pid, detail }
function status({ platform = process.platform, home = os.homedir(), runCommand, request } = {}) {
  const file = unitPath(platform, home)
  const installed = !!(file && fs.existsSync(file))
  if (platform === 'win32') return windowsStatus({ file, installed, runCommand, request })
  if (platform === 'darwin') {
    const r = run('launchctl', ['print', `gui/${uid()}/${LABEL}`])
    if (!r.ok) return { installed, loaded: false, running: false, pid: null, file }
    const pid = (r.out.match(/^\s*pid = (\d+)/m) || [])[1]
    const state = (r.out.match(/^\s*state = (\S+)/m) || [])[1] || ''
    return { installed, loaded: true, running: state === 'running', pid: pid ? Number(pid) : null, state, file }
  }
  if (platform === 'linux') {
    const r = run('systemctl', ['--user', 'show', UNIT, '--property=ActiveState,MainPID'])
    const active = (r.out.match(/ActiveState=(\S+)/) || [])[1] || ''
    const pid = Number((r.out.match(/MainPID=(\d+)/) || [])[1] || 0) || null
    return { installed, loaded: active !== '' && active !== 'inactive', running: active === 'active', pid, state: active, file }
  }
  return { installed: false, loaded: false, running: false, pid: null, file: null }
}

// 写单元文件(已有且内容不同 ⇒ 先备份)并加载。返回 { file, backup, steps: [{cmd, ok, err}] }
function install(spec, { platform = process.platform, home = os.homedir(), runCommand = run, wait = sleepSync, launchdTimeoutMs = 2000, launchdPollMs = 100,
  label, userId, request } = {}) {
  const file = unitPath(platform, home)
  if (!file) throw new Error('这个平台不支持自动安装服务')
  const text = platform === 'win32' ? render(platform, spec, label ? { label } : {}) : render(platform, spec)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.mkdirSync(spec.logDir, { recursive: true, mode: 0o700 }) // 日志里有群消息摘要;顺带建出的 ~/.sbot 也是 700
  let backup = null
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== text) {
    backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}`
    fs.copyFileSync(file, backup)
  }
  fs.writeFileSync(file, text)
  // 单元文件里写了环境变量的值(多半是 key)⇒ 只给自己读写;没写就是普通权限
  if (Object.keys(spec.env || {}).length) fs.chmodSync(file, 0o600)
  const steps = []
  const step = (bin, args, tolerate) => { const r = runCommand(bin, args); steps.push({ cmd: [bin, ...args].join(' '), ok: r.ok || !!tolerate, err: r.ok ? '' : r.err }); return r }
  if (platform === 'darwin') {
    steps.push(...launchdReload({ label: LABEL, file, runCommand, wait, timeoutMs: launchdTimeoutMs, intervalMs: launchdPollMs }))
  } else if (platform === 'win32') {
    // 先让正在跑的托管进程停掉服务(先请求、宽限期后才强停),再按定义重新注册并启动;
    // schtasks /Create /F 原地替换同名任务
    const commands = runCommand === run ? win().run : runCommand
    const ask = request || win().hostRequestSync
    const name = JSON.parse(text).Label
    const stopped = ask(name, { cmd: 'stop', reason: 'reinstall' }, { timeoutMs: 75_000 })
    const gone = !!(stopped.ok || stopped.absent)
    steps.push({ cmd: 'stop the running service', ok: gone, err: gone ? '' : String(stopped.error || 'no reply') })
    if (!gone) return { file, backup, steps }
    // 任务实例可能还没完全退出:先结束它,免得「同时只许一个实例」吞掉下面的 /Run
    if (win().taskExists(name, { runCommand: commands })) {
      const end = win().schtasks(['/End', '/TN', name], { runCommand: commands })
      steps.push({ cmd: end.cmd, ok: true, err: end.ok ? '' : end.err })
    }
    steps.push(...win().bootstrap(file, { runCommand: commands, ...(userId ? { userId } : {}) }).steps)
  } else {
    step('systemctl', ['--user', 'daemon-reload'])
    step('systemctl', ['--user', 'enable', UNIT])
    step('systemctl', ['--user', 'restart', UNIT])
  }
  return { file, backup, steps }
}

// Windows 重启:托管进程停掉服务(请求 → 宽限 → 强停)、立刻再起,等新进程起来才回话 ——
// 不结束任务本身,不会出现两个服务。托管进程不在(任务没在跑)就直接运行任务。
function windowsRestart({ home, runCommand = win().run, request = win().hostRequestSync }) {
  const label = windowsLabel(unitPath('win32', home))
  const r = request(label, { cmd: 'restart', wait: true }, { timeoutMs: 75_000 })
  if (r.ok) return { ok: true, out: '' }
  if (!r.absent) return { ok: false, err: String(r.error || '托管进程没有完成重启') }
  win().schtasks(['/Change', '/TN', label, '/ENABLE'], { runCommand }) // stop 停用过的任务:重启就是要它跑起来
  const started = win().schtasks(['/Run', '/I', '/TN', label], { runCommand })
  return started.ok ? { ok: true, out: '' } : { ok: false, err: started.err, code: started.code }
}

function restart({ platform = process.platform, home = os.homedir(), runCommand, request } = {}) {
  if (platform === 'darwin') return run('launchctl', ['kickstart', '-k', `gui/${uid()}/${LABEL}`])
  if (platform === 'linux') return run('systemctl', ['--user', 'restart', UNIT])
  if (platform === 'win32') return windowsRestart({ home, runCommand, request })
  return { ok: false, err: '这个平台不支持' }
}

// Async form for a daemon restarting itself after an in-place package upgrade.
// systemctl restart waits for the old process to exit, so the daemon must keep
// its event loop free to handle SIGTERM while this command is in flight.
// Windows:托管进程收下请求就回话(服务自己调用时,回话之后它就会被停掉),
// 托管进程不在才运行任务。
const runTaskAsync = (label) => new Promise((resolve) => execFile(win().systemExe('schtasks.exe'), ['/Run', '/I', '/TN', label], { encoding: 'utf8', windowsHide: true }, (e, stdout, stderr) => {
  resolve(e ? { ok: false, out: String(stdout || ''), err: String(stderr || e.message || e).trim(), code: e.code ?? e.status } : { ok: true, out: String(stdout || '') })
}))

function restartAsync({ platform = process.platform, home = os.homedir(), request, startTask = runTaskAsync } = {}) {
  let bin, args
  if (platform === 'darwin') { bin = 'launchctl'; args = ['kickstart', '-k', `gui/${uid()}/${LABEL}`] }
  else if (platform === 'linux') { bin = 'systemctl'; args = ['--user', 'restart', UNIT] }
  else if (platform === 'win32') {
    const label = windowsLabel(unitPath('win32', home))
    return (request || win().hostRequest)(label, { cmd: 'restart', wait: false }, { timeoutMs: 15_000 }).then((r) => {
      if (r.ok) return { ok: true, out: '' }
      if (!r.absent) return { ok: false, err: String(r.error || '托管进程没有回话') }
      return startTask(label)
    })
  }
  else return Promise.resolve({ ok: false, err: '这个平台不支持' })
  return new Promise((resolve) => execFile(bin, args, { encoding: 'utf8', windowsHide: true }, (e, stdout, stderr) => {
    resolve(e ? { ok: false, out: String(stdout || ''), err: String(stderr || e.message || e).trim(), code: e.code ?? e.status } : { ok: true, out: String(stdout || '') })
  }))
}

// Windows 停止 / 启动:停 = 托管进程停掉服务(请求 → 宽限 → 强停)后结束任务实例,任务留着,
// 并停用任务,到 start、restart 或重新 install 为止都不再起来(登录也不起);启动 = 启用并运行任务(已在跑就不动)。
// 安装脚本升级前后、用户手动都用它。
function stop({ platform = process.platform, home = os.homedir(), runCommand, request } = {}) {
  if (platform !== 'win32') return { ok: false, err: '这个平台不支持' }
  const label = windowsLabel(unitPath('win32', home))
  const commands = runCommand || win().run
  const stopped = (request || win().hostRequestSync)(label, { cmd: 'stop', reason: 'stop requested' }, { timeoutMs: 75_000 })
  if (!stopped.ok && !stopped.absent) return { ok: false, err: String(stopped.error || '托管进程没有停下') }
  if (win().taskExists(label, { runCommand: commands })) {
    win().schtasks(['/End', '/TN', label], { runCommand: commands })
    // 任务的登录触发器每 5 分钟重复一次:不停用的话,停下的服务几分钟后又会被拉起来
    // (安装脚本先停服务再换文件,正好撞上)。停用到 start 或重新 install 为止。
    const off = win().schtasks(['/Change', '/TN', label, '/DISABLE'], { runCommand: commands })
    if (!off.ok) return { ok: false, err: off.err || 'the task could not be disabled' }
  }
  return { ok: true, wasRunning: !!stopped.ok }
}

function start({ platform = process.platform, home = os.homedir(), runCommand, request } = {}) {
  if (platform !== 'win32') return { ok: false, err: '这个平台不支持' }
  const label = windowsLabel(unitPath('win32', home))
  const commands = runCommand || win().run
  const host = (request || win().hostRequestSync)(label, { cmd: 'status' }, { timeoutMs: 5000 })
  if (host.ok) return { ok: true, already: true }
  if (!win().taskExists(label, { runCommand: commands })) return { ok: false, err: 'not installed', missing: true }
  win().schtasks(['/Change', '/TN', label, '/ENABLE'], { runCommand: commands }) // stop 停用过它;本来就启用时没有影响
  const started = win().schtasks(['/Run', '/I', '/TN', label], { runCommand: commands })
  return started.ok ? { ok: true } : { ok: false, err: started.err }
}

// 正在切换的升级记下的切换进程号:数据目录取服务定义里的 --data-dir,没有就是默认的 ~/.sbot
function switchHelperPid(file, home) {
  try {
    let dataDir = path.join(home, '.sbot')
    try { const args = win().readSpec(file).ProgramArguments || []; const i = args.indexOf('--data-dir'); if (i > 0 && args[i + 1]) dataDir = args[i + 1] } catch {}
    const job = JSON.parse(fs.readFileSync(path.join(dataDir, 'update.json'), 'utf8')).job
    return job?.state === 'switching' && Number.isSafeInteger(job.helperPid) && job.helperPid > 0 ? job.helperPid : null
  } catch { return null }
}

function uninstall({ platform = process.platform, home = os.homedir(), runCommand, request } = {}) {
  const file = unitPath(platform, home)
  const steps = []
  if (platform === 'darwin') {
    const r = run('launchctl', ['bootout', `gui/${uid()}/${LABEL}`]); steps.push({ cmd: 'launchctl bootout', ok: true, err: r.ok ? '' : r.err })
  } else if (platform === 'linux') {
    const r = run('systemctl', ['--user', 'disable', '--now', UNIT]); steps.push({ cmd: 'systemctl --user disable --now', ok: r.ok, err: r.ok ? '' : r.err })
  } else if (platform === 'win32') {
    // 停服务、结束并删除任务(连同控制台升级用的一次性任务);日志与数据目录都留着
    const label = windowsLabel(file)
    const commands = runCommand || win().run
    // 升级切换的任务先结束、再删:它还在跑的话会在下面停掉服务之后把服务重新注册回来。
    // 结束任务只结束到无窗口的宿主,切换进程自己还活着(PC28 实测)⇒ 按它记下的进程号一并结束。
    if (win().taskExists(`${label} upgrade`, { runCommand: commands })) {
      win().schtasks(['/End', '/TN', `${label} upgrade`], { runCommand: commands })
      // 记下的进程号可能早已不是切换进程(中断后进程号被别的程序用上):确认它是 node 才结束
      const helper = switchHelperPid(file, home)
      const image = helper ? commands(win().systemExe('tasklist.exe'), ['/FI', `PID eq ${helper}`, '/FO', 'CSV', '/NH']) : null
      if (helper && /^"node\.exe"/i.test(String(image?.out || '').trim())) commands(win().systemExe('taskkill.exe'), ['/PID', String(helper), '/T', '/F'])
      const r = win().schtasks(['/Delete', '/TN', `${label} upgrade`, '/F'], { runCommand: commands })
      steps.push({ cmd: r.cmd, ok: r.ok, err: r.ok ? '' : r.err })
    }
    steps.push(...win().bootout(label, { runCommand: commands, ...(request ? { request } : {}) }).steps)
    if (file) fs.rmSync(win().taskXmlFile(file), { force: true })
  }
  let removed = false
  if (file && fs.existsSync(file)) { fs.unlinkSync(file); removed = true }
  if (platform === 'linux') run('systemctl', ['--user', 'daemon-reload'])
  return { file, removed, steps }
}

module.exports = { LABEL, UNIT, SUPERVISED_ENV, xmlEsc, sdQuote, buildPath, versionedPath, stableNodeBin, envRefs, serviceSpec, launchdPlist, systemdUnit, windowsDefinition, unitPath, render, windowsHint, status, install, restart, restartAsync, stop, start, uninstall, launchdServiceMissing, launchdBootstrapRace, waitForLaunchdUnload, launchdReload, run, uid }
