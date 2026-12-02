// Shared Windows executable resolution for spawning agent CLIs (claude, codex).
//
// npm-installed CLIs on Windows are `.cmd` batch shims that Node's spawn() (no
// shell) cannot execute directly — you get ENOENT even though the command works in
// the terminal. And a bare extensionless file on PATH is npm's POSIX shell shim,
// which Windows' CreateProcess also can't run. So: resolve to a *runnable* file
// honouring PATHEXT (native .exe preferred over an npm .cmd shim), and run a
// .cmd/.bat through cmd.exe with an ARGV array (NOT shell:true — Node still quotes
// each arg, and callers feed the prompt via stdin, dodging cmd.exe metacharacter
// mangling). POSIX: pure passthrough, so the Mac/Linux path is byte-for-byte the
// same as calling the bin directly.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const IS_WIN = process.platform === 'win32'

const isFile = (p) => { try { return fs.statSync(p).isFile() } catch { return false } }

// nvm 把每个 node 版本各装一套,bin 目录名里带版本号;新到旧排,先试最近装的那套
function nvmBinDirs(home) {
  const root = path.join(home, '.nvm', 'versions', 'node')
  try { return fs.readdirSync(root).sort().reverse().map((v) => path.join(root, v, 'bin')) } catch { return [] }
}

// 配置钉死的绝对路径指空时,找**同一个程序**的另一份 —— 不切模型、不清会话、不报错。
// 典型情况:CLI 自更新把新版装进 nvm 前缀、homebrew 那份被清掉,配置钉的路径指空
// ⇒ 每轮都失败,而新版明明就在 ~/.nvm/…/bin 里。候选顺序 = PATH 各目录 → 原生安装器 ~/.local/bin →
// homebrew / usr-local → nvm 各版本。只管「绝对路径且文件不在」;裸名字照旧交给 PATH。
// 返回 { bin, fallback }:fallback 非空 = 这次用的不是配置那条,调用方记一行日志让人去改配置。
const FIXED_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'] // 两个常见全局前缀;单测把它换成空,免得本机真实安装混进沙箱
function locateBin(bin, { fixedDirs = FIXED_DIRS } = {}) {
  if (!bin || !path.isAbsolute(bin) || isFile(bin)) return { bin, fallback: null }
  const home = os.homedir()
  const dirs = [...(process.env.PATH || '').split(path.delimiter), path.join(home, '.local', 'bin'), ...fixedDirs, ...nvmBinDirs(home)]
  const name = path.basename(bin)
  for (const d of dirs) {
    if (!d) continue
    const p = path.join(d, name)
    if (p !== bin && isFile(p)) return { bin: p, fallback: p }
  }
  return { bin, fallback: null }
}

function resolveSpawn(bin, args) {
  const loc = locateBin(bin) // 所有起 agent 进程的地方(轮次 / 旗子探针 / 版本探针 / 登录态探针)都经这里,一处兜底全覆盖
  return { ...runnableCommand(loc.bin, args), fallback: loc.fallback }
}

// Only the Windows half of resolveSpawn, without looking for another copy:
// what spawn() needs to start exactly `bin`. POSIX: unchanged.
function runnableCommand(bin, args) {
  if (!IS_WIN) return { file: bin, spawnArgs: args }
  const resolved = resolveWinExecutable(bin)
  if (!resolved) return { file: bin, spawnArgs: args } // not found → let ENOENT surface with the caller's hint
  const ext = path.extname(resolved).toLowerCase()
  if (ext === '.cmd' || ext === '.bat') {
    // An npm shim (or our forwarder to one) is started as what it runs: the
    // native .exe, or node with the package's script. cmd.exe cannot carry
    // every argument (a multi-line system prompt ends the command at the
    // first line break; a quote inside an argument turns & and | into
    // commands), so it is only the fallback for other batch files.
    const direct = unwrapCmdShim(resolved)
    if (direct) return { file: direct.file, spawnArgs: [...direct.args, ...args] }
    // A path with a space is quoted by spawn(), and cmd /s then strips that
    // leading quote together with the last quote on the line ('C:\Program' is
    // not recognized: npm in Program Files, a user name with a space). Starting
    // it through `call` keeps the line from beginning with a quote.
    const via = /\s/.test(resolved) ? ['call', resolved] : [resolved]
    return { file: process.env.ComSpec || 'cmd.exe', spawnArgs: ['/d', '/s', '/c', ...via, ...args] }
  }
  return { file: resolved, spawnArgs: args } // real .exe → spawn directly, cleanest
}

// What an npm cmd-shim (and the one-line forwarder the runner installer puts
// in tools\bin) starts, read from the file: { file, args } or null when the
// file is not one of those or what it names is not there.
//   @"%~dp0..\pkg\claude\claude.cmd" %*                      forwarder
//   "%dp0%\node_modules\...\claude.exe"   %*                  native program
//   "%_prog%"  "%dp0%\node_modules\@openai\codex\bin\codex.js" %*  node script
function unwrapCmdShim(file, depth = 0) {
  if (depth > 3) return null
  let text
  try { if (fs.statSync(file).size > 16384) return null; text = fs.readFileSync(file, 'utf8') } catch { return null }
  const dir = path.dirname(file)
  const at = rel => path.resolve(dir, rel.replace(/\\/g, path.sep))
  const exists = p => { try { return fs.statSync(p).isFile() } catch { return false } }
  const forward = /^@"%~dp0([^"%]+)" %\*\s*$/m.exec(text)
  if (forward && /\.(cmd|bat)$/i.test(forward[1]) && text.trim().split(/\r?\n/).length === 1) return unwrapCmdShim(at(forward[1]), depth + 1)
  const script = /"%_prog%"\s+"%dp0%\\([^"%]+)"\s+%\*/.exec(text)
  if (script && exists(at(script[1]))) return { file: process.execPath, args: [at(script[1])] }
  const exe = /^\s*"%dp0%\\([^"%]+\.exe)"\s+%\*\s*$/mi.exec(text)
  if (exe && exists(at(exe[1]))) return { file: at(exe[1]), args: [] }
  return null
}

// A minimal `where`: resolve a bare command against PATH + PATHEXT. PATHEXT order
// (.EXE before .CMD) means a native <bin>.exe is preferred over an npm .cmd shim.
function resolveWinExecutable(bin) {
  const tryFile = (p) => { try { return fs.statSync(p).isFile() ? p : null } catch { return null } }
  const exts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  // Resolve one path to a *runnable* file: honour an explicit extension, else try
  // each PATHEXT. NEVER match a bare extensionless file — on PATH that's npm's POSIX
  // shell shim (a file literally named `claude`/`codex`), which Windows' CreateProcess
  // cannot execute; its runnable sibling is `<bin>.cmd`/`.exe`.
  const runnable = (p) => (path.extname(p) ? tryFile(p) : null) || exts.map((e) => tryFile(p + e)).find(Boolean) || null

  if (bin.includes('/') || bin.includes('\\') || path.extname(bin)) return runnable(bin)

  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    const hit = runnable(path.join(dir, bin))
    if (hit) return hit
  }
  return null
}

// Sends `signal` to a child this process started. Windows has no signals:
// kill() ends only the direct child, which for an npm-installed CLI is the
// cmd.exe shim with the real program still running under it. So on Windows a
// started process that is still running has its whole tree ended first
// (taskkill /T /F, which needs the root still alive to find the tree), then
// kill() ends the shim if anything is left. A process that has already exited
// is never looked up again: its pid may belong to someone else by now.
// Anything that is not a started process (a stand-in) only gets kill().
// POSIX: exactly child.kill(signal).
function killChildTree(child, signal = 'SIGKILL') {
  if (!child) return
  const { ChildProcess, spawn } = require('node:child_process')
  if (IS_WIN && child instanceof ChildProcess && child.pid && child.exitCode === null && child.signalCode === null) {
    let tk
    try { tk = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true }) } catch { tk = null }
    if (tk) {
      let done = false
      const after = () => { if (done) return; done = true; try { child.kill(signal) } catch { /* already gone */ } }
      tk.once('exit', after); tk.once('error', after)
      return
    }
  }
  try { child.kill(signal) } catch { /* already gone */ }
}

module.exports = { IS_WIN, resolveSpawn, runnableCommand, resolveWinExecutable, locateBin, killChildTree, unwrapCmdShim }
