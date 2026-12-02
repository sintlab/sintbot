// 数据目录收紧:daemon 的状态目录(~/.sbot)里有群聊正文(turns.jsonl)、登录与操作审计(audit.jsonl)、
// 反馈本、被打断请求的原文、日志和控制台会话令牌。默认 755 / 644 的权限下,同一台机器上的其他系统用户
// (多见于 Linux 服务器)都能读到。
//
// 目录收成 700 就足以把别的用户挡在门外;顶层文件和 logs/ 里的文件再收成 600,目录权限被改回去时仍有一层。
// 新文件由各写入方自己带 0o600 创建,这里负责把旧版本留下的文件收紧,每次启动跑一遍。
// 只动这一个目录,不碰项目目录;符号链接不跟(lstat),免得改到目录外的东西。
//
// Windows 没有这套权限位,看的是目录的访问控制表:目录在本人的个人文件夹里时,系统给的权限本来就只有
// 本人、SYSTEM 和管理员;放在别处(另一块盘、共享文件夹)时会继承那里的权限,别的用户读得到配置里的凭据
// 和群聊正文。这种目录断开继承,只留这三者,并让里面的文件继承这一份 —— 原子替换用的临时文件、备份
// 都生在目录里,自然也是私有的。

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const DIR_MODE = 0o700
const FILE_MODE = 0o600

const within = (child, parent) => {
  const rel = path.win32.relative(path.win32.resolve(parent), path.win32.resolve(child))
  return rel === '' || (!rel.startsWith('..') && !path.win32.isAbsolute(rel))
}

// Windows:个人文件夹之外的数据目录收成只有本人、SYSTEM、管理员可访问。→ { changed, error }
// 改不动不阻断启动,但要出声(warn):目录还按原来的权限敞着。
function secureWindowsDir(dir, { home = os.homedir(), env = process.env, user, run = spawnSync, warn = () => {} } = {}) {
  if (within(dir, home)) return { changed: false, error: '' }
  let who = user
  try { who = who || require('../winservice').defaultUserId(env) } catch { /* 问不到账户名 */ }
  if (!who) { warn(`could not tell this account's name; ${dir} keeps the access rules of its parent folder`); return { changed: false, error: 'no account name' } }
  const icacls = path.win32.join(env.SystemRoot || env.SYSTEMROOT || env.windir || 'C:\\Windows', 'System32', 'icacls.exe')
  // SYSTEM 和 Administrators 用固定的 SID:组名随系统语言变。目录早就在、有人给 Everyone、
  // Authenticated Users、Users 单独授过权的,一并去掉(去继承不动这些单独授的)。
  const r = run(icacls, [dir, '/inheritance:r', '/grant:r', `${who}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F',
    '/remove:g', '*S-1-1-0', '*S-1-5-11', '*S-1-5-32-545'],
    { encoding: 'utf8', windowsHide: true })
  if (r.error || r.status !== 0) {
    const error = String(r.error?.message || r.stderr || r.stdout || `icacls exited ${r.status}`).trim().split('\n')[0]
    warn(`could not make ${dir} private (${error}); other accounts that can open its parent folder can read it`)
    return { changed: false, error }
  }
  return { changed: true, error: '' }
}

// → 收紧过的路径列表(本来就严的不算)
function secureDataDir(dir, { platform = process.platform, windows = {} } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE })
  if (platform === 'win32') return secureWindowsDir(dir, windows).changed ? [dir] : []
  const changed = []
  const tighten = (p, mode) => {
    let st
    try { st = fs.lstatSync(p) } catch { return }
    if (st.isSymbolicLink() || (st.mode & 0o777 & ~mode) === 0) return
    try { fs.chmodSync(p, mode); changed.push(p) } catch { /* 别人的文件改不动:不阻断启动 */ }
  }
  const files = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(d, e.name)) } catch { return [] } }
  tighten(dir, DIR_MODE)
  for (const f of files(dir)) tighten(f, FILE_MODE)
  const logs = path.join(dir, 'logs')
  tighten(logs, DIR_MODE)
  for (const f of files(logs)) tighten(f, FILE_MODE)
  return changed
}

module.exports = { secureDataDir, secureWindowsDir, DIR_MODE, FILE_MODE }
