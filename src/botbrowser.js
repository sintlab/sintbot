'use strict'
// The robot browser (macOS): one Chrome with its own data directory inside
// SintBot's data directory, run by a launchd job of its own — not by the
// service, so a restart or an upgrade of the service never restarts it — and
// reached by every conversation's browser tool and by the console's takeover
// page. It runs only while it is used: it is the same program as the
// person's own Chrome, and while it runs and theirs does not, the Dock and
// links opened from other apps land in it. A tool call, a script or the
// console wakes it (src/botbrowserjob.js); unused, it closes. What it is
// started with, which port it takes, how a turn's executor reaches it, when
// it closes and what the console shows are the core's (browser_step, ABI
// 58); this file finds the program, writes the job, starts and stops it, and
// reads what listens.
//
// A person's own Chrome is never touched: the core refuses a data directory
// that is, holds or lies inside one of theirs; nothing here stops a process
// by program name (only this job, and only once it is proven to be the robot
// browser); no Chrome setting or policy is written for the machine; the
// keychain is left alone; the browser is never made the default one.
//
// Settings: the top-level `robotBrowser` of the configuration, `{ enabled,
// port }`. The port stays when the browser is turned off, so it comes back
// where scripts expect it.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const cdp = require('./cdp')
const { browserStep } = require('./agent/privatecore')
const { toolsRoot } = require('./runnerinstall')
const job = require('./botbrowserjob')

const TOOL = 'chrome-devtools-mcp'
const TOOL_VERSION = '1.15.0'
const PACKAGES = Object.freeze({ [TOOL]: `${TOOL}@${TOOL_VERSION}` })
// How long a quit or an unload may take before going on regardless; how long
// a start may take to answer is the core's (browser_step launch, waitMs).
const QUIT_WAIT_MS = 6_000

// The window says whose it is: a name in the profile menu, a graphite frame,
// and labels at the front of the bookmarks bar, shown on every page.
const MARK = Object.freeze({
  name: 'SintBot · 机器人浏览器',
  color: (0xFF000000 | 0x3A3A3C) | 0, // Chrome keeps a signed 32-bit ARGB
  labels: ['SintBot 机器人浏览器', '勿登录个人账号', 'SintBot robot browser', 'No personal accounts'],
})
// The label folders are known by these ids, not by their names, so a change
// of wording renames them in place instead of adding more.
const MARK_GUIDS = ['5b1a7b07-0b5e-4c11-9d6e-5b1a7b000001', '5b1a7b07-0b5e-4c11-9d6e-5b1a7b000002',
  '5b1a7b07-0b5e-4c11-9d6e-5b1a7b000003', '5b1a7b07-0b5e-4c11-9d6e-5b1a7b000004']
const BOOKMARK_ROOTS = [['bookmark_bar', '0bc5d13f-2cba-5d74-951f-3f233fe6c908', 'Bookmarks bar'],
  ['other', '82b081ec-3dd3-529c-8475-ab6c344590dd', 'Other bookmarks'],
  ['synced', '4cf2e351-0e85-532b-bb37-df045d8f8d0f', 'Mobile bookmarks']]

const { run, uid, pause } = job
const isObj = v => v && typeof v === 'object' && !Array.isArray(v)

function chromeProgram(home = os.homedir(), exists = fs.existsSync) {
  const inApp = 'Google Chrome.app/Contents/MacOS/Google Chrome'
  return [path.join('/Applications', inApp), path.join(home, 'Applications', inApp)].find(file => exists(file)) || ''
}

// The tool's entry script, when the pinned version is installed in SintBot's
// own tools folder and passed its check (the installer places the shared
// link in tools/bin only then); '' otherwise.
function toolEntry(env = process.env, home = os.homedir()) {
  try {
    if (!fs.existsSync(path.join(toolsRoot(env, home), 'bin', TOOL))) return ''
    const dir = path.join(toolsRoot(env, home), 'pkg', TOOL, 'lib', 'node_modules', TOOL)
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    const bin = isObj(pkg.bin) ? pkg.bin[TOOL] : null
    if (pkg.version !== TOOL_VERSION || typeof bin !== 'string') return ''
    const entry = path.join(dir, bin)
    return fs.existsSync(entry) ? entry : ''
  } catch { return '' }
}

// The tool answers --version with its bare version number.
function verifyTool(target, { run: spawn = require('node:child_process').spawnSync } = {}) {
  const r = spawn(process.execPath, [fs.realpathSync(target), '--version'], { encoding: 'utf8', timeout: 30_000 })
  const version = String(r.stdout || '').trim()
  const ok = r.status === 0 && version === TOOL_VERSION
  return { ok, version: ok ? version : '', error: ok ? '' : String(r.stderr || version || `exit ${r.status}`).slice(0, 1000) }
}

// ── Marks: written to the profile while the browser is not running ─────────
function mergeInto(base, patch) {
  let changed = false
  for (const [k, v] of Object.entries(patch)) {
    if (isObj(v)) {
      if (!isObj(base[k])) { base[k] = {}; changed = true }
      if (mergeInto(base[k], v)) changed = true
    } else if (base[k] !== v) { base[k] = v; changed = true }
  }
  return changed
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.sintbot-tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

// A file Chrome cannot have open (the browser is stopped); one that cannot be
// read as JSON is left as it is.
function patchJsonFile(file, patch) {
  let text = null
  try { text = fs.readFileSync(file, 'utf8') } catch {}
  let obj = {}
  if (text !== null) {
    try { obj = JSON.parse(text) } catch { return 'unreadable' }
    if (!isObj(obj)) return 'unreadable'
  }
  if (!mergeInto(obj, patch)) return 'same'
  writeJsonAtomic(file, obj)
  return 'written'
}

// The first start imports the bookmarks file; later ones keep their own copy,
// so a running browser gets its labels through ensureLabels below.
function patchBookmarks(file, labels, now = Date.now()) {
  const stamp = String((now + 11644473600000) * 1000) // microseconds since 1601
  const folder = (id, guid, name) => ({ children: [], date_added: stamp, date_last_used: '0', date_modified: stamp, guid, id: String(id), name, type: 'folder' })
  let text = null
  try { text = fs.readFileSync(file, 'utf8') } catch {}
  let doc
  if (text === null) doc = { roots: Object.fromEntries(BOOKMARK_ROOTS.map(([key, guid, name], i) => [key, folder(i + 1, guid, name)])), version: 1 }
  else {
    try { doc = JSON.parse(text) } catch { return 'unreadable' }
    if (!isObj(doc?.roots?.bookmark_bar) || !Array.isArray(doc.roots.bookmark_bar.children)) return 'unreadable'
  }
  const bar = doc.roots.bookmark_bar
  let maxId = 0
  const walk = node => { if (!isObj(node)) return; maxId = Math.max(maxId, Number(node.id) || 0); if (Array.isArray(node.children)) node.children.forEach(walk) }
  Object.values(doc.roots).forEach(walk)
  const want = labels.slice(0, MARK_GUIDS.length).map((name, i) => {
    const old = bar.children.find(c => isObj(c) && c.guid === MARK_GUIDS[i])
    return old ? { ...old, name } : folder(++maxId, MARK_GUIDS[i], name)
  })
  const next = [...want, ...bar.children.filter(c => !(isObj(c) && MARK_GUIDS.includes(c.guid)))]
  if (text !== null && JSON.stringify(next) === JSON.stringify(bar.children)) return 'same'
  bar.children = next
  delete doc.checksum
  writeJsonAtomic(file, doc)
  return 'written'
}

// Where a path really leads: its deepest existing part with every link
// followed, then the parts not made yet.
function realOf(p) {
  const rest = []
  for (let cur = path.resolve(p); ;) {
    try { return path.join(fs.realpathSync(cur), ...rest) } catch {}
    const up = path.dirname(cur)
    if (up === cur) return path.resolve(p)
    rest.unshift(path.basename(cur)); cur = up
  }
}

function applyMark(dataDir, mark = MARK) {
  const profile = path.join(dataDir, 'Default')
  const out = { prefs: 'error', bookmarks: 'error' }
  try {
    fs.mkdirSync(profile, { recursive: true, mode: 0o700 })
    out.prefs = patchJsonFile(path.join(profile, 'Preferences'), {
      browser: { theme: { user_color2: mark.color, color_variant2: 1, is_grayscale2: false } },
      profile: { name: mark.name, using_default_name: false },
      bookmark_bar: { show_on_all_tabs: true },
    })
  } catch {}
  try { out.bookmarks = patchBookmarks(path.join(profile, 'Bookmarks'), mark.labels) } catch {}
  return out
}

// Labels of a running browser, written through its own bookmarks page (the
// browser keeps its bookmarks in a store the file above only seeds). Never
// throws: 'same' | 'written' | 'error'.
async function ensureLabels(browserUrl, labels = MARK.labels, { timeoutMs = 8000, settleMs = 1500 } = {}) {
  let b = null, p = null, targetId = null
  try {
    const v = await cdp.versionInfo(browserUrl, { timeoutMs: 2000 })
    b = new cdp.CdpSession(v.webSocketDebuggerUrl, { timeoutMs })
    await cdp.connectWithin(b)
    targetId = (await b.call('Target.createTarget', { url: 'chrome://bookmarks/', background: true })).targetId
    await pause(settleMs)
    p = new cdp.CdpSession(`ws://${new URL(browserUrl).host}/devtools/page/${targetId}`, { timeoutMs })
    await cdp.connectWithin(p)
    const ev = async expression => {
      const r = await p.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (r.exceptionDetails) throw new Error('bookmarks page script failed')
      return r.result.value
    }
    const READ = `(async () => { const t = await chrome.bookmarks.getTree(); const bar = t[0].children.find(c => c.folderType === 'bookmarks-bar') || t[0].children[0]; return JSON.stringify({ id: bar.id, kids: (bar.children || []).map(c => ({ id: c.id, title: c.title, url: c.url || '', n: (c.children || []).length })) }) })()`
    const front = kids => labels.every((name, i) => kids[i] && !kids[i].url && !kids[i].n && kids[i].title === name)
    const bar = JSON.parse(await ev(READ))
    if (front(bar.kids)) return 'same'
    // Ours are empty folders carrying one of the labels; the person's own stay.
    const ours = bar.kids.filter(c => !c.url && !c.n && labels.includes(c.title)).map(c => String(c.id))
    await ev(`(async () => { for (const id of ${JSON.stringify(ours)}) await chrome.bookmarks.remove(id); const titles = ${JSON.stringify(labels)}; for (let i = 0; i < titles.length; i++) await chrome.bookmarks.create({ parentId: ${JSON.stringify(String(bar.id))}, index: i, title: titles[i] }); return 'ok' })()`)
    return front(JSON.parse(await ev(READ)).kids) ? 'written' : 'error'
  } catch { return 'error' } finally {
    try { p?.close() } catch {}
    if (b) {
      if (targetId) { try { await b.call('Target.closeTarget', { targetId }) } catch {} }
      try { b.close() } catch {}
    }
  }
}

// ── The launchd job ─────────────────────────────────────────────────────────
const xmlEsc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
function plistXml(label, argv) {
  return ['<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">', '<dict>',
    '  <key>Label</key>', `  <string>${xmlEsc(label)}</string>`,
    '  <key>ProgramArguments</key>', '  <array>', ...argv.map(a => `    <string>${xmlEsc(a)}</string>`), '  </array>',
    // Loaded only while the browser is in use, and started only by a wake
    // (src/botbrowserjob.js): not at load, not at login (the file is not in
    // LaunchAgents), and not again when it exits — Chrome leaving after an
    // update, or a person quitting it, closes it until the next tool call. A
    // close is Chrome quitting by itself, so its cookies and session are
    // written down (a signal would cut that short).
    '  <key>ProcessType</key>', '  <string>Interactive</string>',
    '  <key>StandardOutPath</key>', '  <string>/dev/null</string>',
    '  <key>StandardErrorPath</key>', '  <string>/dev/null</string>',
    '</dict>', '</plist>', ''].join('\n')
}

// Whether Codex's own configuration names a server "chrome-devtools": a table
// [mcp_servers.chrome-devtools] (the name bare or quoted, a comment after it),
// a dotted key under [mcp_servers] or at the top, or an inline table. Text in
// a multi-line string or a comment does not count: a server that is not
// there must never be switched off (Codex stops every turn on that).
function codexNamesOwnServer(text) {
  const NAME = 'chrome-devtools'
  const keyPath = s => {
    const out = []
    const re = /\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(\.|$)/y
    let m, at = 0
    while (at < s.length && (re.lastIndex = at, m = re.exec(s))) {
      out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2] !== undefined ? m[2] : m[3])
      if (!m[4]) return re.lastIndex >= s.length ? out : null
      at = re.lastIndex
    }
    return at >= s.length && out.length ? out : null
  }
  let table = []
  let open = null // the quote of a multi-line string being read
  for (const raw of String(text).split('\n')) {
    let line = raw
    if (open) { const end = line.indexOf(open); if (end < 0) continue; line = line.slice(end + 3); open = null }
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const header = /^\[\s*([^\[\]]+?)\s*\]\s*(#.*)?$/.exec(trimmed)
    if (header && !trimmed.startsWith('[[')) { table = keyPath(header[1]) || ['?']; if (table[0] === 'mcp_servers' && table[1] === NAME) return true; continue }
    if (trimmed.startsWith('[[')) { table = ['?']; continue }
    const eq = /^((?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_.\s-])+?)\s*=\s*(.*)$/.exec(trimmed)
    if (!eq) continue
    const key = keyPath(eq[1])
    const value = eq[2]
    if (key) {
      const full = [...table, ...key]
      if (full[0] === 'mcp_servers' && full[1] === NAME) return true
      if (full.length === 1 && full[0] === 'mcp_servers' && new RegExp(`(^|[{,\\s])("${NAME}"|'${NAME}'|${NAME})\\s*=`).test(value.replace(/"(?:[^"\\]|\\.)*"(?!\s*=)|'[^']*'(?!\s*=)/g, '""'))) return true
    }
    for (const q of ['"""', "'''"]) { const n = value.split(q).length - 1; if (n % 2 === 1) { open = q; break } }
  }
  return false
}

function createBotBrowser({ stateDir, home = os.homedir(), env = process.env, platform = process.platform,
  exec = run, getConfig, writeConfig, installer = null, log = () => {}, probe = cdp.versionInfo,
  chrome = () => chromeProgram(home), tool = () => toolEntry(env, home), wait = pause,
  // Codex's own configuration names a server "chrome-devtools" (read per turn,
  // where Codex itself reads it: $CODEX_HOME, else ~/.codex).
  codexOwn = () => {
    let text = ''
    try { text = fs.readFileSync(path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml'), 'utf8') } catch { return false }
    return codexNamesOwnServer(text)
  },
  // This machine's console port (a number, a function giving one, or null):
  // the browser is started unable to open it.
  consolePort = null,
  // connectMs: how long the browser may take to accept a connection before
  // closing it falls back to unloading its job.
  labels = ensureLabels, session = (url, opts) => new cdp.CdpSession(url, opts), connectMs = cdp.CONNECT_WAIT_MS, now = Date.now,
  timers = { set: (fn, ms) => setTimeout(fn, ms), clear: id => clearTimeout(id) } } = {}) {
  if (!stateDir || !path.isAbsolute(stateDir)) throw new Error('The robot browser needs an absolute data directory')
  const folder = path.join(stateDir, 'browsers')
  const dataDir = path.join(folder, 'robot')
  const label = 'com.sintbot.browser.' + crypto.createHash('sha256').update(dataDir).digest('hex').slice(0, 10)
  const files = job.filesIn(folder)
  // Where the job file was kept before the browser ran on demand.
  const legacyPlist = path.join(home, 'Library', 'LaunchAgents', `${label}.plist`)
  const mac = platform === 'darwin'
  const state = { busy: false, error: '', running: false, foreign: false, version: '', labelled: false }
  let toolInstaller = null
  let chain = Promise.resolve()
  const serial = fn => { const next = chain.then(fn, fn); chain = next.catch(() => {}); return next }
  let activeCount = () => 0
  // What runs just before it is closed as unused (the day's look at kept
  // sign-ins, src/botbrowsersites.js).
  let beforeSleep = async () => {}
  // The service's own work on it now (borrow): it is not closed meanwhile.
  let borrowed = 0
  let idleTimer = null

  const settings = () => { const s = getConfig()?.robotBrowser; return isObj(s) ? s : {} }
  const enabled = () => mac && settings().enabled === true
  const savedPort = () => Number.isSafeInteger(settings().port) && settings().port >= 1024 && settings().port <= 65535 ? settings().port : null
  const consolePortNow = () => { try { const p = typeof consolePort === 'function' ? consolePort() : consolePort; return Number.isSafeInteger(p) && p > 0 && p <= 65535 ? p : null } catch { return null } }
  const jobNow = () => job.jobOf(label, dataDir, exec)
  const owns = port => job.ownsPort({ label, dataDir, port }, exec)

  function toolState() {
    if (tool()) return 'ready'
    const phase = toolInstaller?.snapshot()[TOOL]?.phase
    if (phase === 'installing' || phase === 'queued') return 'installing'
    if (phase === 'failed') return 'failed'
    return 'missing'
  }
  function installTool() {
    if (tool()) return Promise.resolve(true)
    toolInstaller ||= (installer || (() => require('./runnerinstall').createRunnerInstaller({ env, home, log,
      names: [TOOL], packages: PACKAGES, minFree: 200 * 1024 ** 2, probe: verifyTool })))()
    toolInstaller.ensure([TOOL])
    return toolInstaller.idle().then(() => !!tool())
  }

  async function refresh() {
    const port = savedPort()
    if (!enabled() || !port) { state.running = false; state.foreign = false; state.version = ''; return }
    const seen = await job.whoAnswers({ label, dataDir, port }, { exec, probe })
    state.running = seen.who === 'ours'
    state.foreign = seen.who === 'foreign'
    state.version = seen.version
  }

  function facts() {
    // Loaded with a process: running or starting. A job left loaded after
    // Chrome quit (a person's Cmd+Q, an update) is asleep: the next wake starts it.
    let loaded = false
    try { const j = jobNow(); loaded = j.loaded && !!j.pid } catch {}
    return { type: 'view', platform, enabled: enabled(), chrome: !!chrome(), tool: toolState(), busy: state.busy,
      running: state.running, loaded, foreign: state.foreign, error: state.error, port: savedPort(), version: state.version }
  }
  async function view({ fresh = true } = {}) {
    if (fresh && !state.busy) await refresh()
    return browserStep(facts())
  }

  // Writes the job file and the handle for `port` with this release's
  // arguments. A loaded job started with other ones is closed, so the next
  // wake uses these. '' or why not: 'no-chrome' | 'data-dir'.
  async function prepare(port) {
    const launch = browserStep({ type: 'launch', chrome: chrome() || '', dataDir, home, port, consolePort: consolePortNow() })
    if (!launch.ok) return launch.reason
    // The folder is judged where it really is as well: a link on the way
    // could lead into a person's own Chrome data, and nothing is written
    // there, nor started on it.
    const real = browserStep({ type: 'launch', chrome: chrome() || '', dataDir: realOf(dataDir), home: realOf(home), port, consolePort: consolePortNow() })
    if (!real.ok) return real.reason
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    // Its marks go into the profile while it is closed (a running Chrome
    // writes its own copy over them).
    if (!jobNow().loaded) applyMark(dataDir)
    const xml = plistXml(label, [chrome(), ...launch.args])
    let have = null
    try { have = fs.readFileSync(files.plist, 'utf8') } catch {}
    if (have !== xml) {
      // Under the marker: a wake waits, then loads the new file.
      if (have !== null && jobNow().loaded) await stopHeld(() => writeFileAtomic(files.plist, xml))
      else writeFileAtomic(files.plist, xml)
    }
    writeFileAtomic(files.handle, JSON.stringify({ label, plist: files.plist, dataDir, port, waitMs: launch.waitMs,
      use: files.use, closing: files.closing }))
    return ''
  }
  function removeFiles() { for (const f of [files.plist, files.handle, files.use]) { try { fs.unlinkSync(f) } catch {} } }

  // Asks the robot browser to close (so it writes its cookies down), then
  // unloads the job. Its files and its data directory stay.
  async function stopJob() {
    const j = jobNow()
    const port = savedPort() || job.readHandle(files.handle)?.port || null
    if (j.loaded && j.pid && j.ours && port && owns(port)) {
      try {
        const v = await probe(job.urlOf(port), { timeoutMs: 1500 })
        const ws = new URL(v.webSocketDebuggerUrl)
        if (ws.origin === `ws://127.0.0.1:${port}` && ws.pathname.startsWith('/devtools/browser/')) {
          const c = session(ws.href, { timeoutMs: 2000 })
          try { await cdp.connectWithin(c, connectMs); await c.call('Browser.close').catch(() => {}) } finally { try { c.close() } catch {} }
          for (let waited = 0; waited < QUIT_WAIT_MS && jobNow().pid === j.pid; waited += 200) await wait(200)
        }
      } catch {}
    }
    if (j.loaded) {
      try { exec('launchctl', ['bootout', `gui/${uid()}/${label}`]) } catch {}
      for (let waited = 0; waited < QUIT_WAIT_MS && jobNow().loaded; waited += 200) await wait(200)
    }
    state.running = false; state.version = ''
  }

  // Closes it holding the marker, so a wake that comes meanwhile waits; one
  // that got past the marker just before is taken away again; `then` runs
  // before the marker goes (a new job file, the handle gone).
  async function stopHeld(then = () => {}) {
    let held = false
    for (let tries = 0; !(held = job.holdClosing(files.closing)) && tries < 50; tries++) await wait(100)
    try {
      await stopJob()
      for (let look = 0; look < 5; look++) { await wait(200); if (jobNow().loaded) await stopJob() }
      then()
    } finally { if (held) job.releaseClosing(files.closing) }
  }
  function busyPorts(own) {
    return [...new Set(job.tcpListeners(exec).filter(l => !own || l.pid !== own).map(l => l.port))]
  }
  function save(change) {
    writeConfig(raw => { raw.robotBrowser = { ...(isObj(raw.robotBrowser) ? raw.robotBrowser : {}), ...change } })
  }

  // ── Sleep and wake ────────────────────────────────────────────────────────
  // While it is on, the service looks every so often whether the browser was
  // woken (a tool call, a script) and, once it is loaded, asks the core when
  // it goes to sleep.
  const LOOK_MS = 60_000
  function idleFacts() {
    let loaded = false
    try { loaded = jobNow().loaded } catch {}
    let active = 0
    try { active = Math.max(0, Math.floor(Number(activeCount()) || 0)) } catch {}
    return { type: 'idle', loaded, busy: state.busy || borrowed > 0, idleMs: Math.max(0, Math.round(now() - job.lastUse(files.use))), active }
  }
  function schedule(ms) {
    if (idleTimer) { timers.clear(idleTimer); idleTimer = null }
    if (!enabled()) return
    idleTimer = timers.set(() => { idleTimer = null; void checkIdle() }, Math.max(1_000, ms ?? LOOK_MS))
    idleTimer?.unref?.()
  }
  async function checkIdle() {
    if (!enabled()) return
    try {
      const d = browserStep(idleFacts())
      if (d.sleep) {
        // sleep() asks the core again: a use that came meanwhile keeps it open.
        try { await beforeSleep() } catch (error) { log(`robot browser: the look before closing failed: ${error?.message || error}`) }
        await sleep()
      } else schedule(d.afterMs)
    } catch (error) { log(`robot browser idle check failed: ${error?.message || error}`); schedule(LOOK_MS) }
  }
  // Closes it once the core says it has gone unused long enough. The marker
  // makes a wake that comes now wait for the close; a wake that wrote its use
  // before the marker keeps the browser (asked again with the marker held).
  function sleep() {
    return serial(async () => {
      if (!job.holdClosing(files.closing)) return schedule(LOOK_MS)
      try {
        const d = browserStep(idleFacts())
        if (!d.sleep) return schedule(d.afterMs)
        await stopJob()
        log('robot browser closed: unused')
        schedule(LOOK_MS)
      } finally { job.releaseClosing(files.closing) }
    })
  }
  // Wakes it for the console (the takeover page, a link). { ok, reason? }.
  // A page sends input many times a second: within a moment of a wake that
  // proved it is ours, the use is written and the proof is not run again.
  const PROVEN_MS = 2_000
  let proven = 0
  async function wake({ use = true } = {}) {
    if (!enabled() || !savedPort()) return { ok: false, reason: 'off' }
    if (state.running && !state.foreign && now() - proven < PROVEN_MS && fs.existsSync(files.handle)) {
      if (use) job.touch(files.use, now())
      return { ok: true, url: job.urlOf(savedPort()), version: state.version }
    }
    const r = await job.wake(files.handle, { exec, probe, wait, now, use })
    proven = r.ok ? now() : 0
    state.foreign = r.reason === 'foreign'
    if (r.ok) {
      state.running = true; state.version = r.version || state.version
      if (!state.labelled) { state.labelled = true; void labels(r.url).then(x => { if (x === 'error') { state.labelled = false; log('robot browser labels were not written') } }) }
      schedule(LOOK_MS)
    }
    return r
  }

  // Wakes it for the service's own short work. The wake is not a use: the
  // time of its last use is never written here, so the idle rule closes it
  // after as if it had not been woken, and a use anyone writes meanwhile (a
  // tool call's wake, a takeover page) stands and keeps it open. While the
  // work runs this process does not close it. `work(url, used)`: `used()`
  // tells that someone else began to use it. { ok, reason? }.
  async function borrow(work) {
    const before = job.lastUse(files.use)
    borrowed++
    try {
      const r = await wake({ use: false })
      if (!r.ok) return r
      await work(r.url, () => job.lastUse(files.use) !== before)
      return { ok: true }
    } finally { borrowed--; void checkIdle() }
  }

  // Turns the robot browser on: the tool, a port, the job and its handle,
  // one start to see it answer as itself; the setting is written only then.
  // It closes again once unused. Off: closed, unloaded, its job files gone,
  // the setting written; the data directory and the port stay.
  function setEnabled(on) {
    return serial(async () => {
      if (!mac) throw new Error('The robot browser is available on macOS only')
      state.busy = true; state.error = ''
      try {
        if (!on) {
          if (idleTimer) { timers.clear(idleTimer); idleTimer = null }
          // The handle goes first: a wake from now on starts nothing.
          try { fs.unlinkSync(files.handle) } catch {}
          await stopHeld(removeFiles)
          save({ enabled: false })
          state.running = false; state.foreign = false; state.version = ''
          return
        }
        if (!chrome()) throw Object.assign(new Error('Google Chrome is not installed'), { code: 'no-chrome' })
        if (!(await installTool())) { state.error = 'tool'; return }
        // Already on and answering as itself (a second click, another page):
        // nothing to do; a restart would lose its session sign-ins.
        if (enabled() && savedPort() && jobNow().loaded && owns(savedPort())) { await refresh(); return }
        const j = jobNow()
        const port = browserStep({ type: 'port', saved: savedPort(), busy: busyPorts(j.ours ? j.pid : '') }).port
        if (!port) { state.error = 'port'; return }
        const why = await prepare(port)
        if (why === 'no-chrome') throw Object.assign(new Error('Google Chrome is not installed'), { code: 'no-chrome' })
        if (why) { state.error = why; return }
        const r = await job.wake(files.handle, { exec, probe, wait, now })
        const takeAway = async () => { try { fs.unlinkSync(files.handle) } catch {} await stopHeld(removeFiles) }
        if (!r.ok) { state.error = r.reason === 'foreign' ? 'foreign' : 'start'; await takeAway(); return }
        // The setting is written once it answers; a write that fails takes
        // the job away again, so nothing runs that the setting does not say.
        try { save({ enabled: true, port }) } catch (error) { await takeAway(); throw error }
        state.running = true; state.foreign = false; state.version = r.version || ''
        state.labelled = true
        void labels(r.url).then(x => { if (x === 'error') { state.labelled = false; log('robot browser labels were not written') } })
        schedule(LOOK_MS)
      } finally { state.busy = false }
    })
  }

  // Service start. A job file left in LaunchAgents by an earlier build goes
  // (so nothing starts the browser at login). Off: a job or files of this
  // browser that are still there are taken away. On: the tool is installed
  // again when missing; the port is kept unless something else now holds it
  // (a new one is used only once it is saved); the job file and the handle
  // are written for this release; a browser still running is left to run and
  // closes once unused.
  function ensure() {
    if (!mac) return Promise.resolve()
    return serial(async () => {
      try { if (fs.existsSync(legacyPlist)) fs.unlinkSync(legacyPlist) } catch {}
      if (!enabled()) {
        let stale = false
        try { stale = jobNow().loaded || fs.existsSync(files.plist) || fs.existsSync(files.handle) } catch {}
        if (stale) { log('robot browser is off: its leftover job is taken away'); try { fs.unlinkSync(files.handle) } catch {} await stopHeld(removeFiles) }
        return
      }
      state.busy = true
      try {
        if (!chrome()) { if (jobNow().loaded) await stopJob(); return }
        if (!(await installTool())) { state.error = 'tool'; return }
        const j = jobNow()
        let port = savedPort()
        const busy = busyPorts(j.ours ? j.pid : '')
        if (!port || busy.includes(port)) {
          const next = browserStep({ type: 'port', saved: port, busy }).port
          if (!next) { state.error = 'port'; return }
          try { save({ port: next }) } catch (error) { state.error = 'port'; log(`robot browser port was not saved: ${error?.message || error}`); return }
          port = next
        }
        const why = await prepare(port)
        state.error = why === 'no-chrome' ? '' : why
      } catch (error) {
        log(`robot browser was not prepared: ${error?.message || error}`)
      } finally { state.busy = false }
      await refresh().catch(() => {})
      schedule(LOOK_MS)
    })
  }

  // What a turn needs, or null when the robot browser is not on, its tool is
  // not installed or the core does not carry it: the address for
  // SBOT_BROWSER_URL and the executor's own settings (the core's), for a
  // project directory. The server starts through the wrapper, which wakes
  // the browser on the first tool call.
  function forTurn({ runner, workdir }) {
    const port = savedPort()
    const entry = enabled() && port ? tool() : ''
    if (!entry || !workdir || !['claude', 'codex'].includes(runner)) return null
    if (!browserStep(facts()).carry) return null
    const url = job.urlOf(port)
    let own = false
    if (runner === 'codex') { try { own = codexOwn() === true } catch {} }
    return { url, runner, ...browserStep({ type: 'tools', runner, browserUrl: url, node: process.execPath,
      wrapper: require('./browsermcp').FILE, handle: files.handle, entry,
      workdir: path.resolve(workdir), tmp: fs.realpathSync(os.tmpdir()), codexOwn: own }) }
  }

  return {
    label, dataDir, handleFile: files.handle,
    enabled, view, setEnabled, ensure, forTurn, refresh, wake, checkIdle,
    // What a conversation is told about and what a turn carries: the core's
    // answer (on, with Chrome and its tool, its last start not failed, its
    // port not held by something else).
    available: () => { try { return !!(savedPort() && browserStep(facts()).carry) } catch { return false } },
    // The address of the robot browser while it is on and its port is its
    // own (the takeover page and scripts reach it there), or null.
    url: () => (enabled() && savedPort() && !state.foreign ? job.urlOf(savedPort()) : null),
    // How many takeover pages hold it now (the console tells).
    setActive: fn => { if (typeof fn === 'function') activeCount = fn },
    setBeforeSleep: fn => { if (typeof fn === 'function') beforeSleep = fn },
    borrow, lastUse: () => job.lastUse(files.use),
    stop: () => { if (idleTimer) { timers.clear(idleTimer); idleTimer = null } },
    idle: () => chain,
  }
}

function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, text, { mode: 0o600 })
  fs.renameSync(tmp, file)
}

let mcpSeq = 0
// The Claude Code side of a turn: the server file the turn's --mcp-config
// names, written next to the turn's settings files and kept a day.
function writeMcpConfig(dir, config, now = Date.now()) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const name of fs.readdirSync(dir)) {
    if (!/^browser-[0-9a-f]{16}\.json$/.test(name)) continue
    try { const file = path.join(dir, name); if (now - fs.statSync(file).mtimeMs > 86_400_000) fs.unlinkSync(file) } catch {}
  }
  const text = JSON.stringify(config)
  const file = path.join(dir, `browser-${crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)}.json`)
  const tmp = `${file}.${process.pid}.${mcpSeq++}.tmp`
  fs.writeFileSync(tmp, text, { mode: 0o600 })
  fs.renameSync(tmp, file)
  return file
}

module.exports = { createBotBrowser, writeMcpConfig, chromeProgram, toolEntry, verifyTool, applyMark, patchBookmarks,
  ensureLabels, plistXml, codexNamesOwnServer, tcpListeners: job.tcpListeners, TOOL, TOOL_VERSION, MARK }
