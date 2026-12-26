'use strict'
// Setup mode: `sintbot start --ui` with no configuration serves a local page
// that runs the scan-to-connect flow in this process. The page collects the
// inputs `sintbot connect` would take as flags, shows the QR code, streams the
// step notices, and offers the resume paths (existing app, hand-made group)
// as buttons. Once the configuration is written and initialized, the server
// closes and the caller continues into the normal start.
//
// Everything that decides the flow stays in src/connect.js and the core; this
// module only adapts it to HTTP: arguments in, captured notices out.
const http = require('node:http')
const path = require('node:path')
const { StringDecoder } = require('node:string_decoder')
const { spawnSync } = require('node:child_process')
const { runConnect, runLocalSetup, runWecomSetup, runSlackSetup, qrSvg, probeRunners: connectProbe, EXIT_INTERRUPTED } = require('./connect')
const brand = require('./ui/brandkit')

const QR_URL = /^https:\/\/[^\s]+/
const APP_ID_LINE = /^应用 ID：(cli_[A-Za-z0-9]{6,64})$/m
const CHAT_HINT = /--chat <oc_…>/
const APP_ID = /^cli_[A-Za-z0-9]{6,64}$/
const CHAT_ID = /^oc_[A-Za-z0-9_-]{1,124}$/
const PROJECT_NAME = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,59}$/u
const RUNNERS = Object.freeze(['codex', 'claude'])
const BODY_LIMIT = 16 * 1024

// The same probe runConnect uses, so the page never offers a runner the run
// would then refuse.
function probeRunners(spawn = spawnSync, env = process.env) {
  try { return connectProbe(spawn, env) } catch { return Object.fromEntries(RUNNERS.map(r => [r, false])) }
}

function svgOf(url) {
  return qrSvg(url)
}

// One attempt = one `runConnect` run with captured output. The state object
// is what the page polls; it carries no secrets (the app secret never reaches
// stdout/stderr by design of runConnect).
function createSetupSession({ configFile, dataDir, home, version, runners, connect = runConnect, localSetup = runLocalSetup, wecomSetup = runWecomSetup, slackSetup = runSlackSetup, deps = {},
  initialize = (file, options) => require('./c2install').initializeInstallation(file, options), log = () => {}, env = process.env, installer = null, systemFacts = null }) {
  const state = {
    phase: 'form',            // form | running | waitingChat | done | failed
    mode: 'feishu',           // feishu (scan) | local (a conversation in the console, no chat platform)
    lines: [],                // notices in order (stderr of runConnect)
    qr: null,                 // inline SVG once the scan link is known
    appId: null,              // printed by runConnect after the scan; reused by every retry
    notice: '',               // last notice when stopped or failed
    groupAppId: null,         // app owning the confirmed group
    chatId: null,             // a confirmed created group, reused after cancellation or retry
    initOnly: false,          // the configuration is written; only the journals failed
    rescan: false,            // the last scan was on a personal account: its app is forgotten and the retry scans anew
    modelDefaults: null,      // the live recommendation confirmed before scanning
    wecomStep: null,          // WeCom run: 'scan' while a QR code is shown, 'group' while waiting for the first message
    wecomBotReady: false,     // a scanned bot is held in memory for retries (its credentials never enter state)
    slackStep: null,          // Slack run: 'verify' while both tokens are checked, 'message' while waiting for the first message
    slackTeam: '',            // the workspace both tokens belong to
    slackOpen: null,          // links that open the conversation with the bot
    slackNetwork: false,      // the last Slack run did not reach Slack at all (the page points at its proxy field)
    runners,                  // which executors answered --version
    // The root the run itself defaults to (Windows: D:\Projects when there is a D: drive).
    defaults: { name: 'sintbot', projectsRoot: require('./projectsroot').defaultProjectsRoot({ home }) },
    startedAt: null, endedAt: null,
  }
  let signalHandlers = new Map()
  let current = null
  // Credentials of a bot created by a scan in this session. Kept out of state;
  // a retry reuses them so one setup never creates a second bot.
  let wecomBot = null
  // The two Slack tokens of this session. Kept out of state; a retry reuses
  // them so the person does not have to paste them again.
  let slackTokens = null
  // The proxy chosen on the page for this session (URL and its exceptions),
  // or a direct connection. Kept out of state: the URL may carry a password.
  // Slack always has the field; the other platforms have it where the core's
  // offer says so (src/slackproxy.js setupProxyOffer).
  let slackProxy = null
  // Set when a setup succeeded with the page's proxy field (a proxy or
  // none): the service started in this process then follows what was saved.
  let proxyChosen = false
  const proxyOffer = () => require('./slackproxy').setupProxyOffer(env, typeof systemFacts === 'function' ? systemFacts() : null)
  // The page's proxy line for this platform, taken only where it is shown.
  const takeProxy = (rawInput, mode) => {
    if (typeof rawInput?.proxy !== 'string') return
    if (mode !== 'slack' && !proxyOffer().platforms.includes(mode)) return
    slackProxy = require('./slackproxy').resolveSlackProxy(rawInput.proxy, env)
  }
  let finish
  const completed = new Promise(resolve => { finish = resolve })

  const argvFor = (input) => {
    const argv = ['--config', configFile, '--no-open']
    if (dataDir) argv.push('--data-dir', dataDir)
    if (input.workdir) argv.push('--workdir', input.workdir)
    // Left at the default: the folder is named after the group once the scan
    // tells who it is for (zh 张三的-sintbot, en alex-sintbot).
    else if (input.autoDir) argv.push('--auto-dir')
    else argv.push('--name', input.name || 'sintbot')
    // The page's language names the bot and the group and words the greeting.
    if (input.lang) argv.push('--lang', input.lang)
    if (input.provider) argv.push('--provider', input.provider)
    // The page no longer asks for an executor: without one, a signed-in
    // executor is used, else the group is bound and a model is added later.
    else argv.push('--defer-model')
    if (input.basic) argv.push('--basic')
    if (input.appId) argv.push('--app-id', input.appId)
    if (input.chatId) argv.push('--chat', input.chatId)
    return argv
  }

  const validate = (input) => {
    if (!input || typeof input !== 'object') throw new Error('请填写接入信息')
    const out = {}
    if (input.workdir !== undefined && input.workdir !== '') {
      if (typeof input.workdir !== 'string' || !path.isAbsolute(input.workdir)) throw new Error('项目目录必须是绝对路径')
      out.workdir = path.resolve(input.workdir)
    } else {
      const name = input.name === undefined || input.name === '' ? 'sintbot' : String(input.name)
      if (!PROJECT_NAME.test(name) || name === '.' || name === '..') throw new Error('项目名只能用字母、数字、"."、"_" 和 "-"（最长 60）')
      out.name = name
      // The page asks for this only while the name is still the default.
      if (input.autoDir === true && name === 'sintbot') out.autoDir = true
    }
    if (input.lang === 'zh' || input.lang === 'en') out.lang = input.lang
    if (input.provider !== undefined && input.provider !== '' && input.provider !== 'auto') {
      if (!RUNNERS.includes(input.provider)) throw new Error('执行器只能是 codex 或 claude')
      out.provider = input.provider
    }
    out.basic = input.basic === true
    if (input.appId !== undefined && input.appId !== '') {
      if (!APP_ID.test(input.appId)) throw new Error('应用 ID 应形如 cli_…')
      out.appId = input.appId
    }
    if (input.chatId !== undefined && input.chatId !== '') {
      if (!CHAT_ID.test(input.chatId)) throw new Error('群 ID 应形如 oc_…')
      out.chatId = input.chatId
    }
    return out
  }

  function start(rawInput) {
    if (state.phase === 'running') throw new Error('接入正在进行')
    if (state.phase === 'done') throw new Error('接入已完成')
    if (state.initOnly) return retryInit()
    // A resume (hand-made group) keeps the directory and options of the run
    // that failed, even if the page was reloaded in between.
    if (rawInput && rawInput.chatId && state.input) {
      const keep = state.input
      rawInput = { name: keep.name || undefined, workdir: keep.workdir || undefined, provider: keep.provider || undefined, basic: keep.basic,
        autoDir: keep.autoDir === true, lang: keep.lang || undefined, ...rawInput }
      for (const k of ['name', 'workdir', 'provider']) if (rawInput[k] === '' || rawInput[k] === null) rawInput[k] = keep[k] || undefined
    }
    const input = validate(rawInput)
    takeProxy(rawInput, 'feishu')
    // Every retry reuses the app the first scan created: no second app in the
    // organization, and the same --app-id resume the terminal route offers.
    if (!input.appId && state.appId) input.appId = state.appId
    if (!input.chatId && state.chatId && input.appId === state.groupAppId) input.chatId = state.chatId
    state.phase = 'running'
    state.mode = 'feishu'
    state.rescan = false
    state.wecomStep = null
    state.modelDefaults = null
    state.lines = []
    state.qr = null
    state.notice = ''
    state.startedAt = Date.now()
    state.endedAt = null
    state.input = { name: input.name || null, workdir: input.workdir || null, provider: input.provider || null, basic: input.basic,
      autoDir: input.autoDir === true, lang: input.lang || null }
    signalHandlers = new Map()
    const stderrText = { buf: '' }
    const write = (sink) => (chunk) => {
      sink.buf += String(chunk)
      let nl
      while ((nl = sink.buf.indexOf('\n')) >= 0) {
        const line = sink.buf.slice(0, nl)
        sink.buf = sink.buf.slice(nl + 1)
        sink.onLine(line)
      }
    }
    const stdout = { buf: '', onLine: line => {
      if (QR_URL.test(line)) { if (!state.qr) { state.qr = svgOf(line); state.lines.push('请用手机飞书扫描页面上的二维码。') }; return }
      // The final notice arrives on stdout; the start command does not apply here.
      if (line.trim() && !/\bstart --config\b/.test(line)) state.lines.push(line)
    } }
    stderrText.onLine = line => {
      if (!line.trim()) return
      state.lines.push(line)
      const m = APP_ID_LINE.exec(line)
      if (m) { state.appId = m[1]; state.qr = null }
    }
    const run = (async () => {
      let code
      try {
        code = await connect(argvFor(input), { ...deps, stdout: { write: write(stdout) }, stderr: { write: write(stderrText) },
          isTTY: false, version, env: process.env, home,
          ...(slackProxy ? { proxyChoice: { url: slackProxy.url, noProxy: slackProxy.noProxy } } : {}),
          onModelDefaults: value => { state.modelDefaults = { provider: value.provider, model: value.model, effort: value.effort, name: value.name, source: value.source } },
          onGroupReady: ({ appId, chatId }) => { state.appId = appId; state.groupAppId = appId; state.chatId = chatId },
          // The core said the app of this scan never works (a personal account): the retry creates a new one.
          onRescan: () => { state.appId = null; state.groupAppId = null; state.chatId = null; state.rescan = true },
          signals: { on: (sig, fn) => signalHandlers.set(sig, fn), off: (sig) => signalHandlers.delete(sig) } })
      } catch (error) {
        code = 1
        state.lines.push(error?.message || String(error))
      }
      if (stdout.buf.trim()) stdout.onLine(stdout.buf)
      if (stderrText.buf.trim()) stderrText.onLine(stderrText.buf)
      if (code === EXIT_INTERRUPTED) state.lines.push('已取消，没有写入任何文件。')
      state.qr = null
      state.endedAt = Date.now()
      const last = [...state.lines].reverse().find(l => l.trim()) || ''
      state.notice = last
      if (code === 0) {
        state.phase = 'done'
        proxyChosen = slackProxy !== null; slackProxy = null
        log('setup: configuration written and initialized')
        finish(true)
      } else if (state.appId && state.lines.some(l => CHAT_HINT.test(l))) {
        state.phase = 'waitingChat'
      } else {
        state.phase = 'failed'
        // The configuration exists but the journals do not: retry only that step.
        if (state.lines.some(l => /^初始化失败/.test(l))) { state.initOnly = true; proxyChosen = slackProxy !== null }
      }
      current = null
    })()
    current = run
    return state
  }

  // Setup without a chat platform: no scan, no app; one conversation in the
  // console. Same captured-notice session as the scan run.
  function startLocal(rawInput) { return startConversation(rawInput, 'local') }
  function startWecom(rawInput) { return startConversation(rawInput, 'wecom') }
  function startSlack(rawInput) { return startConversation(rawInput, 'slack') }
  function startConversation(rawInput, mode) {
    if (state.phase === 'running') throw new Error('接入正在进行')
    if (state.phase === 'done') throw new Error('接入已完成')
    if (state.initOnly) return retryInit()
    if (state.appId) throw new Error('这次接入已经创建了飞书应用，请继续完成扫码接入')
    const input = validate({ name: rawInput?.name, workdir: rawInput?.workdir, provider: rawInput?.provider })
    const scan = mode === 'wecom' && rawInput?.scan === true
    if (mode === 'slack') {
      const appToken = typeof rawInput?.appToken === 'string' ? rawInput.appToken.trim() : ''
      const botToken = typeof rawInput?.botToken === 'string' ? rawInput.botToken.trim() : ''
      if (appToken && botToken) slackTokens = { appToken, botToken }
      if (!slackTokens) throw new Error('请填写应用级令牌和 Bot Token')
    }
    takeProxy(rawInput, mode)
    state.phase = 'running'
    state.mode = mode
    state.wecomStep = mode !== 'wecom' ? null : scan && !wecomBot ? 'scan' : 'group'
    state.slackStep = mode === 'slack' ? 'verify' : null
    state.slackTeam = ''
    state.slackOpen = null
    state.slackNetwork = false
    state.modelDefaults = null
    state.lines = []
    state.qr = null
    state.notice = ''
    state.startedAt = Date.now()
    state.endedAt = null
    state.input = { name: input.name || null, workdir: input.workdir || null, provider: input.provider || null, basic: false,
      ...(mode === 'wecom' ? { wecomScan: scan } : {}) }
    signalHandlers = new Map()
    const push = chunk => { for (const line of String(chunk).split('\n')) if (line.trim()) state.lines.push(line) }
    const wecomInput = mode !== 'wecom' ? {} : scan ? { scan: true, ...(wecomBot ? { bot: wecomBot } : {}) }
      : { botId: rawInput?.botId, secret: rawInput?.secret }
    const run = (async () => {
      let code
      try {
        code = await (mode === 'wecom' ? wecomSetup : mode === 'slack' ? slackSetup : localSetup)({ config: configFile, dataDir, name: input.name, workdir: input.workdir, provider: input.provider, deferModel: !input.provider,
          ...(mode === 'slack' ? slackTokens : wecomInput),
          ...(slackProxy ? { proxy: slackProxy.url, noProxy: slackProxy.noProxy } : {}) },
          { ...deps, stdout: { write: push }, stderr: { write: push }, isTTY: false, version, env: process.env, home,
            onModelDefaults: value => { state.modelDefaults = { provider: value.provider, model: value.model, effort: value.effort, name: value.name, source: value.source } },
            ...(mode === 'slack' ? {
              onSlackIdentity: identity => { state.slackTeam = identity?.team || ''
                state.slackOpen = require('./slackverify').slackOpenLinks(identity); state.slackStep = 'message' },
            } : {}),
            ...(scan ? {
              onWecomQr: url => { state.qr = svgOf(url); state.wecomStep = 'scan' },
              onWecomBot: value => { wecomBot = { botId: value.botId, secret: value.secret }; state.wecomBotReady = true; state.qr = null; state.wecomStep = 'group' },
            } : {}),
            signals: { on: (sig, fn) => signalHandlers.set(sig, fn), off: (sig) => signalHandlers.delete(sig) } })
      } catch (error) {
        code = 1
        state.lines.push(error?.message || String(error))
        if (mode === 'slack' && error?.network === true) state.slackNetwork = true
      }
      state.endedAt = Date.now()
      state.qr = null
      state.notice = [...state.lines].reverse().find(l => l.trim()) || ''
      // A bot whose connection was refused is not offered again; the next
      // attempt scans for a new one.
      if (scan && (code === 0 || /^机器人连接(不可用|失败)/.test(state.notice))) { wecomBot = null; state.wecomBotReady = false }
      if (code === 0) { proxyChosen = slackProxy !== null; slackProxy = null; if (mode === 'slack') slackTokens = null }
      if (code === 0) {
        state.phase = 'done'
        log(`setup: ${mode === 'slack' ? 'Slack' : mode === 'wecom' ? 'WeCom' : mode === 'local' ? 'local conversation' : 'Feishu'} configured and initialized`)
        finish(true)
      } else {
        state.phase = 'failed'
        if (state.lines.some(l => /^初始化失败/.test(l))) state.initOnly = true
        // The configuration is written; only the journals are retried.
        if (state.initOnly) proxyChosen = slackProxy !== null
      }
      current = null
    })()
    current = run
    return state
  }

  function retryInit() {
    state.phase = 'running'; state.notice = ''; state.startedAt = Date.now()
    const run = (async () => {
      try {
        initialize(configFile, { dataDir })
        state.initOnly = false
        state.lines.push('初始化完成。')
        state.phase = 'done'
        state.endedAt = Date.now()
        finish(true)
      } catch (error) {
        state.lines.push(`初始化失败（${error?.message || error}）。`)
        state.notice = state.lines[state.lines.length - 1]
        state.phase = 'failed'
        state.endedAt = Date.now()
      }
      current = null
    })()
    current = run
    return state
  }

  // Signals the run exactly like Ctrl-C; runConnect stops at its next step
  // boundary and writes nothing. False when nothing can be cancelled.
  function cancel() {
    if (state.phase !== 'running') return false
    const handler = signalHandlers.get('SIGINT') || signalHandlers.get('SIGTERM')
    if (!handler) return false
    handler()
    return true
  }

  function reset() {
    if (state.phase === 'running' || state.phase === 'done') return false
    state.phase = 'form'; state.lines = []; state.qr = null; state.notice = ''; state.mode = 'feishu'; state.wecomStep = null
    state.slackStep = null; state.slackOpen = null; state.slackNetwork = false
    return true
  }

  // Executors installed in the background become available without a reload.
  const snapshot = () => {
    const installs = installer ? installer.snapshot() : null
    if (installs) for (const [name, s] of Object.entries(installs)) if (s.phase === 'done') state.runners = { ...state.runners, [name]: true }
    return { ...state, lines: state.lines.slice(-60), installs }
  }
  void EXIT_INTERRUPTED
  return { state, snapshot, start, startLocal, startWecom, startSlack, cancel, reset, completed, wait: () => current,
    proxyChosen: () => proxyChosen }
}

// On Windows the page says "this computer" where it says "this Mac": the same
// fixed phrases the console swaps (hostWords in console.html); on macOS the text
// is left exactly as it is.
function hostWords(text, platform = process.platform) {
  if (platform !== 'win32' || typeof text !== 'string') return text
  return text.replace(/(这台|整台) ?Mac\b ?/g, '$1电脑').replace(/在 ?Mac ?上/g, '在电脑上').replace(/\b(this|your|whole|host) Mac\b/gi, '$1 PC')
}

function createSetupServer(options) {
  const { host = '127.0.0.1', port = 4600, version = '', log = () => {}, page = setupPage, offerWecom = process.env.SINTBOT_PLATFORMS === 'all',
    platform = process.platform } = options
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error(hostWords('Setup mode only listens on this Mac', platform))
  const session = createSetupSession(options)
  // The page takes its fonts from the console (read once); without them it still renders, in system fonts.
  brand.brandFonts(log)
  const json = (res, status, body) => {
    const text = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) })
    res.end(text)
  }
  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0, raw = ''
    // Decode as one UTF-8 stream: a character split across two reads must
    // not become two replacement characters in a project name or path.
    const decoder = new StringDecoder('utf8')
    if (Number(req.headers['content-length']) > BODY_LIMIT) { const e = new Error('请求过大'); e.status = 413; return reject(e) }
    req.on('data', chunk => { size += chunk.length; if (size > BODY_LIMIT) { const e = new Error('请求过大'); e.status = 413; reject(e) } else raw += decoder.write(chunk) })
    req.on('end', () => { raw += decoder.end(); try { resolve(raw ? JSON.parse(raw) : {}) } catch { reject(new Error('请求不是 JSON')) } })
    req.on('error', reject)
  })
  let boundPort = port
  const localHost = value => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(value || '') &&
    (Number((value.match(/:(\d+)$/) || [])[1] || 80) === boundPort)
  const server = http.createServer(async (req, res) => {
    try {
      // Local page only: the Host must be this listener (no DNS rebinding) and
      // a browser Origin, when present, must be the same host and port.
      if (!localHost(req.headers.host)) return json(res, 403, { error: 'forbidden' })
      const origin = req.headers.origin
      if (origin) {
        let originHost = null
        try { const parsed = new URL(origin); if (parsed.protocol === 'http:') originHost = parsed.host } catch {}
        if (!originHost || originHost !== req.headers.host) return json(res, 403, { error: 'forbidden' })
      }
      const url = new URL(req.url, 'http://127.0.0.1')
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/setup')) {
        // WeCom is offered only when asked for (SINTBOT_PLATFORMS=all); its setup route stays.
        const html = hostWords(offerWecom ? page({ version }) : page({ version }).replace(WECOM_OPTION, ''), platform)
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        return res.end(html)
      }
      if (req.method === 'GET' && url.pathname === '/api/setup/state') return json(res, 200, session.snapshot())
      if (req.method === 'POST' && url.pathname === '/api/setup/start') {
        if (!/^application\/json/.test(req.headers['content-type'] || '')) return json(res, 415, { error: '需要 JSON' })
        const body = await readBody(req)
        return json(res, 200, { ok: true, state: session.start(body) && session.snapshot() })
      }
      if (req.method === 'POST' && url.pathname === '/api/setup/wecom') {
        if (!/^application\/json/.test(req.headers['content-type'] || '')) return json(res, 415, { error: '需要 JSON' })
        const body = await readBody(req)
        return json(res, 200, { ok: true, state: session.startWecom(body) && session.snapshot() })
      }
      // Slack: the person creates their own app from a prefilled manifest
      // link and pastes two tokens. The core owns the manifest and words every
      // verdict; a token is checked here and never stored in state or sent back.
      // `agentView=1` declares the app as a Slack Agent; the page leaves it off unless the box is ticked.
      if (req.method === 'GET' && url.pathname === '/api/setup/slack/manifest') {
        const manifest = require('./agent/privatecore').connectSlackManifest(url.searchParams.get('name') || '',
          { agentView: url.searchParams.get('agentView') === '1' })
        return json(res, 200, { name: manifest.name, createUrl: manifest.createUrl, hint: manifest.hint, agentView: manifest.agentView })
      }
      // The page's proxy line: the platforms it shows on and what it is
      // prefilled with (masked), as the core decides from this Mac's terminal
      // variables and system settings.
      if (req.method === 'GET' && url.pathname === '/api/setup/proxy') {
        const offer = require('./slackproxy').setupProxyOffer(options.env || process.env,
          typeof options.systemFacts === 'function' ? options.systemFacts() : null)
        return json(res, 200, { platforms: offer.platforms, shown: offer.shown, source: offer.source, note: offer.note, unusable: offer.unusable })
      }
      // The proxy this Mac's terminal set, masked, to prefill the page's field.
      if (req.method === 'GET' && url.pathname === '/api/setup/slack/proxy') {
        return json(res, 200, require('./slackproxy').detectSlackProxy(options.env || process.env))
      }
      if (req.method === 'POST' && url.pathname === '/api/setup/slack/verify') {
        if (!/^application\/json/.test(req.headers['content-type'] || '')) return json(res, 415, { error: '需要 JSON' })
        const body = await readBody(req)
        const verify = require('./slackverify')
        const slackProxy = require('./slackproxy')
        // Checked the way the run will go: through the page's proxy, or directly when it is empty.
        let net = null
        if (typeof body?.proxy === 'string') {
          try { net = slackProxy.slackNet(slackProxy.resolveSlackProxy(body.proxy, options.env || process.env)) }
          catch (error) { return json(res, 200, { step: 'app', ok: false, notice: error.message, proxy: true }) }
        }
        const via = net ? { fetchImpl: net.fetchImpl } : {}
        try {
          const app = await (options.verifySlackAppToken || verify.verifySlackAppToken)(body?.appToken, via)
          if (!app.ok || typeof body?.botToken !== 'string' || !body.botToken.trim()) {
            return json(res, 200, { step: 'app', ok: app.ok, notice: app.notice, network: app.network === true, ...(app.ok ? { links: app.links } : {}) })
          }
          const bot = await (options.verifySlackBotToken || verify.verifySlackBotToken)(body.botToken, { appId: app.appId, ...via })
          return json(res, 200, { step: 'bot', ok: bot.ok, verdict: bot.verdict, notice: bot.notice, network: bot.network === true })
        } finally { net?.close() }
      }
      if (req.method === 'POST' && url.pathname === '/api/setup/slack') {
        if (!/^application\/json/.test(req.headers['content-type'] || '')) return json(res, 415, { error: '需要 JSON' })
        const body = await readBody(req)
        return json(res, 200, { ok: true, state: session.startSlack(body) && session.snapshot() })
      }
      if (req.method === 'POST' && url.pathname === '/api/setup/local') {
        if (!/^application\/json/.test(req.headers['content-type'] || '')) return json(res, 415, { error: '需要 JSON' })
        const body = await readBody(req)
        return json(res, 200, { ok: true, state: session.startLocal(body) && session.snapshot() })
      }
      // Retry (or start) the background executor installs; never blocks the page.
      if (req.method === 'POST' && url.pathname === '/api/setup/install') {
        if (!options.installer) return json(res, 404, { error: 'not found' })
        const body = await readBody(req).catch(() => ({}))
        const names = Array.isArray(body?.names) ? body.names.filter(n => n === 'claude' || n === 'codex') : ['claude', 'codex']
        return json(res, 200, { ok: true, started: options.installer.ensure(names), state: session.snapshot() })
      }
      if (req.method === 'POST' && url.pathname === '/api/setup/cancel') return json(res, 200, { ok: session.cancel() })
      if (req.method === 'POST' && url.pathname === '/api/setup/reset') return json(res, 200, { ok: session.reset() })
      if (req.method === 'GET') { res.writeHead(302, { location: '/' }); return res.end() }
      return json(res, 404, { error: 'not found' })
    } catch (error) {
      if (res.headersSent || res.destroyed) return
      return json(res, error?.status || 400, { error: error?.message || String(error) })
    }
  })
  server.keepAliveTimeout = 1000
  server.on('clientError', (error, socket) => {
    if (!socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
  })
  return {
    server, session,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => {
        server.off('error', reject)
        boundPort = server.address().port
        server.on('error', error => log(`setup server error: ${error.message}`))
        resolve(server.address())
      })
    }),
    // Resolves once the configuration is written; the server is then closed
    // after a short grace so the page can read the final state.
    completed: session.completed,
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()) }),
    log,
  }
}

// Display-only translations: the core's original notices still drive the session.
// Unknown upstream details retain machine-readable error codes without mixing UI languages.
function translateSetupNotice(value, lang = 'en') {
  const line = String(value || '')
  if (lang !== 'zh' && /^还没有配置模型/.test(line)) return 'No model is set up yet: add one on the console’s Models page and the bot starts working.'
  if (lang === 'zh' && /^Could not read live model defaults for /.test(line)) return '无法读取执行器实时推荐的型号和思考深度。请检查执行器登录和网络后重试；本次尚未完成接入。'
  if (lang === 'zh' && /^The live model catalog did not provide/.test(line)) return '实时模型清单没有提供有效的型号和思考深度，请检查执行器登录后重试。'
  if (lang === 'zh') return line.replace(/然后执行 sintbot connect.*$/, '然后在此页面填写群 ID 并继续。')
    .replace(/重新执行 sintbot connect(?: --app-id \S+)?[。]?/g, '在此页面重试。')
    .replace(/可手动执行 sintbot init 重试。/, '请点击「重试初始化」。')
  const exact = {
    "请填写机器人 Bot ID 和 Secret": "Enter the bot ID and secret.",
    "在企业微信里给机器人发一句话（单聊，或在群里 @它）即可完成接入。": "Send the bot any message in WeCom (a direct chat, or @mention it in a group) to finish.",
    "机器人连接失败，请检查凭据和网络": "Could not connect the bot. Check its credentials and your network.",
    "等待消息超时，请在企业微信里给机器人发一句话后重试": "No message arrived. Send the bot a message in WeCom, then retry.",
    "机器人连接不可用，请检查凭据及是否被其他设备使用": "The bot connection is unavailable. Check its credentials and whether another device is using it.",
    "机器人连接尚未完全关闭，请稍后重试": "The bot connection has not closed yet. Please retry shortly.",
    "已取消接入": "Connection cancelled.",
    "企业微信已连接，在企业微信里给机器人发任务即可：单聊直接发，群里 @它。": "WeCom is connected. Send the bot a task in WeCom: message it directly, or @mention it in a group.",
    "请用手机企业微信扫码，按提示创建机器人。": "Scan with WeCom on your phone and follow the prompts to create the bot.",
    "二维码已过期，已换一张新的。": "The QR code expired, so a new one is shown.",
    "机器人已创建。在企业微信里给它发一句话（单聊，或在群里 @它）即可完成接入。": "Bot created. Send it any message in WeCom (a direct chat, or @mention it in a group) to finish.",
    "已经接入企业微信，请使用已有连接": "WeCom is already connected. Use the existing connection.",
    "无法申请企业微信二维码，请检查网络后重试": "Could not get a WeCom QR code. Check your network and retry.",
    "查询扫码结果失败，请检查网络后重试": "Could not check the scan result. Check your network and retry.",
    "扫码已完成，但企业微信没有返回机器人信息，请重试": "The scan finished, but WeCom did not return the bot details. Please retry.",
    "二维码已过期，请重试": "The QR code expired. Please retry.",

    '请填写接入信息': 'Enter the project details.',
    '项目目录必须是绝对路径': 'Enter an absolute path for the project folder.',
    '项目名只能用字母、数字、"."、"_" 和 "-"（最长 60）': 'Use letters, digits, ".", "_" or "-" for the project name (up to 60 characters).',
    '执行器只能是 codex 或 claude': 'Choose Codex or Claude Code.',
    '应用 ID 应形如 cli_…': 'An app ID must start with cli_.',
    '群 ID 应形如 oc_…': 'A group ID must start with oc_.',
    '正在读取执行器推荐的型号和思考深度…': 'Reading the executor’s recommended model and thinking depth…',
    '接入正在进行': 'Setup is already running.', '接入已完成': 'Setup is already complete.',
    '请求过大': 'The request is too large.', '请求不是 JSON': 'The request is not valid JSON.', '需要 JSON': 'Send a JSON request.',
    '请用手机飞书扫描页面上的二维码。': 'Scan this QR code with Feishu on your phone.',
    '请用手机飞书的团队身份扫码。还没有团队：点头像 → 登录更多账号 → 创建新账号，角色选「企业/团队/组织负责人」（免费，不用认证）。': 'Scan with Feishu on your phone while it is on a team account. No team yet: tap your avatar, then Log in to more accounts, then Create new account, and choose the company, team or organization lead role (free, no verification).',
    '等待扫码…': 'Waiting for you to scan…', '等待扫码…（已放慢轮询）': 'Waiting for you to scan… (checking less often)',
    '已切换到 Lark 国际版域名。': 'Switched to the international Lark service.',
    '已取消，没有写入任何文件。': 'Cancelled. No configuration or project files were written.',
    '已获取应用凭证。': 'App credentials received.', '应用已启用。': 'The app is enabled.',
    '这个飞书账号没有团队，接不了机器人。建一个团队：点头像 → 登录更多账号 → 创建新账号，角色选「企业/团队/组织负责人」（免费，不用认证）；已有团队就切过去。然后重新扫码。': 'This Feishu account has no team, so it cannot host the bot. To make one: tap your avatar, then Log in to more accounts, then Create new account, and choose the company, team or organization lead role (free, no verification). If you already have a team, switch to it. Then scan again.',
    '已提交，等组织管理员审核通过。': 'Submitted. Waiting for your organization administrator to approve the app.',
    '应用未启用：请到飞书开发者后台启用该应用后重新执行 sintbot connect。': 'Enable the app in the Feishu developer console, then retry here.',
    '自检通过。': 'Readiness checks passed.', '基础模式，跳过权限开通。': 'Basic setup: skipping permission changes.',
    '基础模式，跳过发布。': 'Basic setup: skipping publication.', '权限已开通。': 'Permissions enabled.',
    '已提交发布。': 'App publication submitted.', '使用你提供的群。': 'Using the group you provided.',
    '群已创建并拉入机器人。': 'Group created and the bot added.', '初始化完成。': 'Initialization complete.',
    '本机对话已就绪，在控制台侧栏点开它，说第一句吧。': 'Your conversation is ready. Open it from the sidebar in the console and say what you need.',
    '这次接入已经创建了飞书应用，请继续完成扫码接入': 'A Feishu app was already created in this setup. Finish connecting by scanning.',
    '连接完成。': 'Connected.', '连接完成，去飞书群里 @机器人 试试吧。': 'Connected. Send your first task to the bot in the Feishu group.',
  }
  if (exact[line]) return exact[line]
  let match
  if ((match = /^新群默认：(.*) · (.*?)。接入后可在控制台修改。$/.exec(line))) return `New group defaults: ${match[1]} · ${match[2]}. You can change them in the console after setup.`
  if ((match = /^对话默认：(.*) · (.*?)。之后可在控制台修改。$/.exec(line))) return `Conversation defaults: ${match[1]} · ${match[2]}. You can change them in the console later.`
  if ((match = /^二维码 (\d+) 秒内有效。$/.exec(line))) return `The QR code expires in ${match[1]} seconds.`
  if ((match = /^应用 ID：(.*)$/.exec(line))) return `App ID: ${match[1]}`
  if ((match = /^项目目录 (.*) 就绪。$/.exec(line))) return `Project folder ready: ${match[1]}`
  if ((match = /^配置已写入 (.*)。$/.exec(line))) return `Configuration saved to ${match[1]}.`
  if ((match = /^目录 (.*) 已存在且非空。/.exec(line))) return `The folder ${match[1]} already contains files. Choose another project name, or enter that folder in the existing-project field.`
  if (/^目录 /.test(line)) return 'This folder is too broad to use as a project. Choose a specific project folder.'
  const codes = [...line.matchAll(/(?:code[ :：]+|HTTP\s+|（)(\d{3,})/g)].map(m => m[1])
  const suffix = codes.length ? ` (code ${[...new Set(codes)].join(', ')})` : ''
  const detail = /（([^）]+)）/.exec(line)?.[1]
  const extra = detail && !/[\u3400-\u9fff]/.test(detail) ? ` (${detail})` : suffix
  if (/^二维码页面未能打开/.test(line)) return 'The separate QR window could not open. Use the QR code on this page.'
  if (/^获取 tenant_access_token 失败/.test(line)) return `Could not obtain an app access token${extra}. Check that the app is available, then retry.`
  if (/^查询应用状态失败/.test(line)) return `Could not read the app status${extra}. Retry after checking the app in the Feishu developer console.`
  if (/^审核超时/.test(line)) return 'Approval is still pending. Retry after your organization administrator approves the app.'
  if (/^自检未通过|^自检失败/.test(line)) return `Readiness checks failed${extra}. Review the bot, event subscriptions and permissions in the Feishu developer console, then retry.`
  if (/^自检有提醒/.test(line)) return `Readiness checks reported warnings${extra}. Setup can continue, but some bot features may be unavailable. Review permissions and event subscriptions in the Feishu developer console.`
  if (/^权限开通失败/.test(line)) return `Could not enable permissions${extra}. Setup can continue; ask an administrator to enable messaging and card permissions in the Feishu developer console.`
  if (/^发布失败（210304）/.test(line)) return 'Publication failed (210304). Enable the bot as the default app ability in the Feishu developer console, then create and publish a version. Until publication, only the developer can use it.'
  if (/^发布失败/.test(line)) return `Publication failed${extra}. Setup can continue. Publish a version in the Feishu developer console; until then, only the developer can use the bot.`
  if (/^应用可用范围不含你|^自动建群失败/.test(line)) return `Could not create the group${extra}. Create a Feishu group, add the bot, then enter its group ID here to continue.`
  if (/^创建项目目录失败/.test(line)) return `Could not create the project folder${extra}. Check folder permissions and retry.`
  if (/^写入 .* 失败/.test(line)) return `Could not save the configuration${extra}. Check folder permissions and retry.`
  if (/^初始化失败/.test(line)) return `Initialization failed${extra}. Your configuration is saved. Choose Retry initialization.`
  if (/[\u3400-\u9fff]/.test(line)) return `Setup could not complete this step${suffix}. Check the app in the Feishu developer console and retry.`
  return line
}

const WECOM_OPTION = '<option value="wecom" data-i18n="channelWecom">企业微信</option>'

function setupPage({ version = '' } = {}) {
  return String.raw`<!doctype html>
<html lang="en" data-sintbot-setup="true"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>SintBot · Connect Feishu</title>
<style>
:root{color-scheme:light;${brand.TOKENS_BASE}
${brand.TOKENS_LIGHT}}
:root[data-theme=dark]{color-scheme:dark;${brand.TOKENS_DARK}}
${brand.brandFonts()}
*{box-sizing:border-box}body{margin:0;background:var(--sb-grain),var(--sb-ground);color:var(--sb-fg);font:400 13px/1.6 var(--sb-sans);letter-spacing:0;-webkit-font-smoothing:antialiased}
button,input,select{font:inherit;color:inherit}button,select,summary{cursor:pointer}button,input,select,summary{transition:background-color .15s,border-color .15s,box-shadow .15s,color .15s}
.topbar{height:56px;border-bottom:1px solid var(--sb-part);box-shadow:0 1px 0 var(--sb-part-hi);padding:0 24px;display:flex;align-items:center;justify-content:space-between;gap:12px}.brand{display:flex;align-items:center;gap:9px}.brand .logo{display:block;flex:none;width:22px;height:22px}.brand .logo.rev,:root[data-theme=dark] .brand .logo{display:none}:root[data-theme=dark] .brand .logo.rev{display:block}.brand .word{display:block;flex:none;width:62.77px;height:14px;color:var(--sb-fg)}.ver{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:2px;font:400 9.5px/1 var(--sb-mono);letter-spacing:.07em;text-transform:uppercase;color:var(--sb-fg2);background:var(--sb-tint);box-shadow:inset 0 0 0 .5px var(--sb-line)}.toolbar{display:flex;gap:8px;align-items:center}
.wrap{max-width:880px;margin:0 auto;padding:40px 24px 24px}.setup{display:grid;grid-template-columns:228px minmax(0,1fr);border-radius:8px;overflow:hidden;background:var(--sb-plate);box-shadow:var(--sb-edge)}.intro{padding:28px 24px;border-right:1px solid var(--sb-part);box-shadow:1px 0 0 var(--sb-part-hi)}h1{font:500 22px/1.2 var(--sb-sans);letter-spacing:-.03em;margin:0 0 10px}h2{font:500 16px/1.3 var(--sb-sans);letter-spacing:-.02em;margin:0}:lang(zh) h1,:lang(zh) h2{letter-spacing:0}.sub{color:var(--sb-fg2);font-size:12px;line-height:20px;margin:0}.steps{list-style:none;margin:28px 0 0;padding:0;display:grid;gap:20px}.steps li{display:grid;grid-template-columns:24px minmax(0,1fr);gap:10px;position:relative}.step-num{width:24px;height:24px;display:grid;place-items:center;border-radius:50%;font:400 10px/1 var(--sb-mono);color:var(--sb-fg2);background:var(--sb-dish-bg);box-shadow:var(--sb-dish)}.steps strong{display:block;font-size:13px;font-weight:500;color:var(--sb-fg2)}.steps small{display:block;font-size:12px;line-height:18px;color:var(--sb-fg2);margin-top:3px}.steps li.active .step-num{color:var(--sb-on-pri);background:var(--sb-fg);box-shadow:var(--sb-gap)}.steps li.active strong{color:var(--sb-fg)}.steps li.complete .step-num{font-size:0;color:var(--sb-fg)}.local-note{margin-top:28px;padding-top:16px;border-top:1px solid var(--sb-part);box-shadow:inset 0 1px 0 var(--sb-part-hi);font-size:12px;line-height:18px;color:var(--sb-fg2)}.card{padding:28px 32px;min-width:0}.section-head{margin-bottom:20px}.section-head .hint{margin-top:4px}
label.f,.field-label{display:block;font:500 12px/16px var(--sb-sans);margin:0 0 8px;color:var(--sb-fg2)}.field{margin-bottom:18px}.hint{color:var(--sb-fg2);font-size:12px;line-height:18px;margin:6px 0 0;overflow-wrap:anywhere}.hint a{color:var(--sb-fg);text-underline-offset:2px}.mono{font:400 11.5px/1.5 var(--sb-mono);letter-spacing:0}input:is([type=text],[type=password]){width:100%;min-width:0;height:36px;padding:0 12px;border:0;border-radius:4px;font:400 13.5px/20px var(--sb-sans);color:var(--sb-fg);background:var(--sb-well);box-shadow:var(--sb-sunk)}input:is([type=text],[type=password])::placeholder{color:var(--sb-fg3);opacity:1}input:is([type=text],[type=password]):focus{outline:2px solid var(--sb-fg);outline-offset:0}input[type=password],#slackProxy,#chatId,#workdir,#wecomBotId{font-family:var(--sb-mono);font-size:12px}
.folder{margin-top:9px}:is(.folder,.progress-details)>summary{display:flex;align-items:center;gap:10px;min-height:30px;list-style:none;font:500 12.5px/1.3 var(--sb-sans);color:var(--sb-fg2)}:is(.folder,.progress-details)>summary::-webkit-details-marker{display:none}:is(.folder,.progress-details)>summary:hover,:is(.folder,.progress-details)[open]>summary{color:var(--sb-fg)}:is(.folder,.progress-details)>summary::after{content:"";order:2;flex:none;box-sizing:border-box;width:22px;height:22px;margin-left:auto;border:1px solid transparent;border-radius:50%;background:var(--sb-key);box-shadow:var(--sb-lift)}:is(.folder,.progress-details)>summary:hover::after{filter:brightness(var(--sb-hover))}:is(.folder,.progress-details)>summary::before{content:"";order:3;flex:none;width:22px;height:22px;margin-left:-32px;background:linear-gradient(var(--sb-fg),var(--sb-fg)) center/7px 1.2px no-repeat,linear-gradient(var(--sb-fg),var(--sb-fg)) center/1.2px 7px no-repeat;transition:transform .25s var(--sb-ease)}:is(.folder,.progress-details)[open]>summary::before{transform:rotate(45deg)}.folder[open] .folder-body{padding-top:10px}.folder-body .f{font-weight:400}
input:is([type=checkbox],[type=radio]){position:relative;display:inline-grid;place-items:center;flex:none;width:16px;height:16px;margin:0;border:0;border-radius:4px;-webkit-appearance:none;appearance:none;background:var(--sb-well);box-shadow:var(--sb-sunk);cursor:pointer}input[type=radio]{border-radius:50%}input:is([type=checkbox],[type=radio]):checked{background:var(--sb-fg);box-shadow:var(--sb-gap)}.steps li.complete .step-num::after,input[type=checkbox]:checked::after{content:"";width:11px;height:11px;background:currentColor;-webkit-mask:/*icon:check@11*/url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' width='11' height='11' fill='none' stroke='%23000' stroke-width='2.727' stroke-linecap='butt' stroke-linejoin='round'%3E%3Cpath d='M5 12l5 5l10 -10'/%3E%3C/svg%3E") center/contain no-repeat;mask:/*icon:check@11*/url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' width='11' height='11' fill='none' stroke='%23000' stroke-width='2.727' stroke-linecap='butt' stroke-linejoin='round'%3E%3Cpath d='M5 12l5 5l10 -10'/%3E%3C/svg%3E") center/contain no-repeat}input[type=checkbox]:checked::after{background:var(--sb-on-pri)}
.advanced{padding-top:12px;border-top:1px solid var(--sb-part);box-shadow:inset 0 1px 0 var(--sb-part-hi);margin-top:4px;margin-bottom:16px}.check{display:flex;gap:8px;align-items:flex-start;font-size:13px;color:var(--sb-fg);margin-top:10px}.check input{margin:2px 0 0}.advanced .hint{margin-left:24px;font-size:11px}.actions{display:grid;gap:10px;margin-top:24px}.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.slack-step{display:flex;gap:10px;align-items:flex-start;margin:18px 0 0}.slack-step>div{flex:1;min-width:0}.slack-step strong{display:block;font-size:13.5px;font-weight:500;line-height:24px}.slack-step .hint{margin:2px 0 8px}.slack-step input:not([type=checkbox]){flex:1;min-width:0}.slack-step .row input{width:auto}.slack-note:empty{display:none}.slack-note{margin:8px 0 0!important}.slack-proxy{margin:16px 0 0}.slack-proxy .hint{margin:6px 0 0}.slack-proxy.bad input{box-shadow:var(--sb-sunk),inset 0 0 0 1.5px var(--sb-signal)}#slackOpenBox{margin:12px 0 0}
a.btn{text-decoration:none}.btn{display:inline-flex;justify-content:center;align-items:center;gap:8px;height:32px;min-height:32px;padding:0 14px;border:1px solid transparent;border-radius:999px;font:500 12.5px/1 var(--sb-sans);letter-spacing:0;color:var(--sb-fg);background:var(--sb-key);box-shadow:var(--sb-lift);cursor:pointer;transition:transform .08s,box-shadow .08s,filter .12s}.btn:hover:not(:disabled){filter:brightness(var(--sb-hover))}.btn:active:not(:disabled){transform:translateY(.5px);filter:none;background:var(--sb-key-down);box-shadow:var(--sb-gap)}.btn.primary{color:var(--sb-on-pri);background:var(--sb-key-pri)}.btn.primary:active:not(:disabled){background:var(--sb-key-pri-down)}.btn:disabled{color:var(--sb-off-fg);background:var(--sb-key-off);box-shadow:none;cursor:default}.actions>.btn{width:100%;height:44px;min-height:44px;font-size:13.5px}.actions .secondary{height:40px;min-height:40px;color:var(--sb-fg2);background:none;box-shadow:none}.actions .secondary:hover:not(:disabled){color:var(--sb-fg);filter:none;background:var(--sb-key);box-shadow:var(--sb-lift)}.actions .secondary:disabled{background:none}.action-note{text-align:center;font-size:12px;color:var(--sb-fg2);margin:0}.team-how{font:inherit;color:var(--sb-fg);background:none;border:0;padding:0;cursor:pointer;text-decoration:underline;text-underline-offset:2px}.team-steps{display:block;margin-top:6px;line-height:1.5;text-wrap:balance}
.error,.slack-note.bad:not(:empty){display:flex;gap:8px;align-items:baseline;color:var(--sb-fg)}.error{font-size:12.5px;line-height:18px;margin-top:10px;overflow-wrap:anywhere}.error:empty{display:none}.error::before,.slack-note.bad::before{content:"";flex:none;width:7px;height:7px;border-radius:50%;background:var(--sb-lamp-fail);transform:translateY(-1px)}
:focus:not(:focus-visible){outline:none}.btn:focus-visible,.picker-btn:focus-visible,.seg button:focus-visible{outline:1.5px solid var(--sb-fg);outline-offset:3px}summary:focus-visible{outline:1.5px solid var(--sb-fg);outline-offset:2px;border-radius:4px}input:is([type=checkbox],[type=radio]):focus-visible{outline:1.5px solid var(--sb-fg);outline-offset:2px}
.run-head{display:flex;align-items:center;justify-content:space-between;gap:12px}.status{display:flex;align-items:center;gap:10px}.status::before{content:"";flex:none;width:11px;height:11px;border-radius:50%;background:var(--sb-lamp);box-shadow:inset 0 0 0 .5px rgba(0,0,0,.14)}.status.running::before{background:var(--sb-signal);box-shadow:0 0 0 2.5px rgba(255,97,26,.17);animation:sb-lamp 1.8s ease-in-out infinite}.status.waitingChat::before{background:none;box-shadow:inset 0 0 0 2px var(--sb-signal)}.status.failed::before{background:var(--sb-lamp-fail);box-shadow:none}.status.done::before{background:var(--sb-lamp-ok);box-shadow:none}.run-summary{min-height:20px;margin:8px 0 16px;color:var(--sb-fg2);font-size:13px;line-height:1.6;overflow-wrap:anywhere}
/* The QR stays white in both themes so a phone can read it; the 5px shell around it is the brand's frame for a screen. */
.qr{display:flex;justify-content:center;padding:8px 0 22px}.qr:empty{display:none}.qr svg{display:block;width:min(224px,100%);height:auto;aspect-ratio:1;background:#fff;border:10px solid #fff;border-radius:4px;box-shadow:0 0 0 .5px var(--sb-rim),0 0 0 5px var(--sb-well),0 0 0 5.5px var(--sb-rim)}
.defaults{margin:12px 0;padding:9px 12px;border-radius:4px;font:400 11px/1.5 var(--sb-mono);letter-spacing:.02em;color:var(--sb-window-fg);background:var(--sb-window);box-shadow:var(--sb-recess);overflow-wrap:anywhere}.progress-details{margin-top:14px;padding-top:12px;border-top:1px solid var(--sb-part);box-shadow:inset 0 1px 0 var(--sb-part-hi)}.log{margin-top:8px;max-height:180px;overflow:auto;padding:12px 14px;border-radius:4px;font:400 11.5px/1.7 var(--sb-mono);color:var(--sb-window-fg);background:var(--sb-window);box-shadow:var(--sb-recess);white-space:pre-wrap;overflow-wrap:anywhere}.state-actions{margin-top:14px}.footer{display:flex;justify-content:space-between;gap:12px;padding-top:16px;font:400 9.5px/1.4 var(--sb-mono);letter-spacing:.07em;text-transform:uppercase;color:var(--sb-fg2)}:lang(zh) .footer{font:400 11.5px/1.4 var(--sb-sans);letter-spacing:.03em;text-transform:none}.hidden{display:none!important}
.picker{position:relative}.picker-btn{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 12px 0 11px;border:1px solid transparent;border-radius:999px;font:500 12.5px/1 var(--sb-sans);color:var(--sb-fg);background:var(--sb-key);box-shadow:var(--sb-lift);white-space:nowrap}.picker-btn:hover,.picker.open .picker-btn{filter:brightness(var(--sb-hover))}.picker-btn svg{width:14px;height:14px;flex:none;stroke-width:2.143}.picker-btn .chev{width:12px;height:12px;opacity:.65;stroke-width:2.5;transition:transform .15s}.picker.open .chev{transform:rotate(180deg)}.picker-menu{position:absolute;right:0;top:calc(100% + 6px);min-width:160px;margin:0;padding:4px;list-style:none;border-radius:8px;background:var(--sb-plate);box-shadow:var(--sb-edge),var(--sb-drop),0 0 0 .5px var(--sb-rim);z-index:30}.picker-menu[hidden]{display:none}.picker-menu li{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:30px;padding:0 10px;border-radius:4px;font-size:12.5px;color:var(--sb-fg2);cursor:pointer;outline:none}.picker-menu li:hover,.picker-menu li.cur{background:var(--sb-tint);color:var(--sb-fg)}.picker-menu li[aria-selected=true]{color:var(--sb-fg);font-weight:500}.picker-menu li svg{width:14px;height:14px;visibility:hidden;stroke-width:2.143}.picker-menu li[aria-selected=true] svg{visibility:visible}.native{display:none!important}
.seg{display:inline-flex;flex-wrap:wrap;gap:2px;padding:3px;border-radius:7px;background:var(--sb-well);box-shadow:var(--sb-sunk)}.seg button{display:inline-flex;align-items:center;gap:8px;height:34px;padding:0 14px;border:1px solid transparent;border-radius:4px;font:500 13px/1 var(--sb-sans);color:var(--sb-fg2);background:var(--sb-key);box-shadow:var(--sb-lift);cursor:pointer;transition:transform .08s,box-shadow .08s}.seg button::before{content:"";width:4px;height:4px;border-radius:50%;background:var(--sb-lamp)}.seg button:hover{color:var(--sb-fg);filter:brightness(var(--sb-hover))}.seg button[aria-checked=true]{color:var(--sb-fg);background:var(--sb-key-down);box-shadow:none;transform:translateY(.5px)}.seg button[aria-checked=true]::before{background:var(--sb-fg)}
.runners{display:grid;border-radius:4px;background:var(--sb-tint);box-shadow:inset 0 0 0 .5px var(--sb-line)}.runner{display:flex;align-items:center;gap:10px;min-height:44px;padding:6px 8px 6px 12px}.runner+.runner{border-top:1px solid var(--sb-part);box-shadow:inset 0 1px 0 var(--sb-part-hi)}.runner .rdot{width:8px;height:8px;border-radius:50%;flex:none;background:var(--sb-lamp);box-shadow:inset 0 0 0 .5px rgba(0,0,0,.14)}.runner .nm{font-size:13.5px;font-weight:500;min-width:92px}.runner .st{flex:1;min-width:0;color:var(--sb-fg2);font-size:12px;line-height:18px;overflow-wrap:anywhere}.runner.ok .rdot{background:var(--sb-lamp-ok);box-shadow:none}.runner.busy .rdot{background:var(--sb-signal);box-shadow:0 0 0 2.5px rgba(255,97,26,.17);animation:sb-lamp 1.8s ease-in-out infinite}.runner.bad .rdot{background:var(--sb-lamp-fail);box-shadow:none}.runner .btn{height:28px;min-height:28px;padding:0 12px;font-size:12px;flex:none}.slack-step .row .btn,.state-actions .btn,#wecomManualStart{height:36px;min-height:36px}@keyframes sb-lamp{50%{box-shadow:0 0 0 4.5px rgba(255,97,26,.05)}}
@media(max-width:680px){.wrap{max-width:520px;padding:24px 16px 20px}.setup{grid-template-columns:minmax(0,1fr)}.intro{padding:20px;border-right:0;border-bottom:1px solid var(--sb-part);box-shadow:0 1px 0 var(--sb-part-hi)}h1{margin-bottom:5px}.steps{display:flex;gap:12px;margin-top:16px}.steps li{display:flex;align-items:center;gap:6px;flex:1}.steps small,.local-note{display:none}.steps strong{line-height:16px}.step-num{flex:none}.card{padding:20px}.section-head{margin-bottom:16px}.topbar{padding:0 16px}}
@media(max-width:400px){.topbar{padding:0 12px}.toolbar{gap:5px}.picker-btn .lbl{display:none}.wrap{padding:20px 12px 14px}.intro,.card{padding:16px}.steps{gap:5px}.steps li{gap:5px}.footer{flex-wrap:wrap}.row .btn{flex:1}.section-head{margin-bottom:14px}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{transition:none!important}.btn:active{transform:none}.runner.busy .rdot,.status.running::before{animation:none}}
</style></head><body>
<header class="topbar"><div class="brand">${brand.MARK}${brand.MARK_REVERSED}${brand.WORDMARK}<span class="ver">${String(version).replace(/[&<>"\']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])}</span></div><div class="toolbar"><select id="theme" class="native" aria-hidden="true" tabindex="-1"><option value="system" data-i18n="systemTheme">跟随系统</option><option value="light" data-i18n="lightTheme">亮色</option><option value="dark" data-i18n="darkTheme">暗色</option></select><select id="language" class="native" aria-hidden="true" tabindex="-1"><option value="en">English</option><option value="zh">简体中文</option></select></div></header>
<main class="wrap"><div class="setup">
<aside class="intro"><h1 data-i18n="title">连接你的项目</h1><p class="sub" data-i18n="intro">选好项目与执行器，接入飞书后就能在群里交代任务。</p><ol class="steps"><li class="active"><span class="step-num">1</span><div><strong data-i18n="step1">配置项目</strong><small data-i18n="step1Note">选择工作目录与执行器</small></div></li><li><span class="step-num">2</span><div><strong data-i18n="step2">飞书扫码</strong><small data-i18n="step2Note">用手机确认授权</small></div></li><li><span class="step-num">3</span><div><strong data-i18n="step3">开始使用</strong><small data-i18n="step3Note">自动建群，发送第一条任务</small></div></li></ol><p class="local-note" data-i18n="localHint">也可以先在本机对话，之后再接飞书。</p></aside>
<section class="card" id="form"><div class="section-head"><h2 data-i18n="projectHeading">项目设置</h2><p class="hint" data-i18n="projectIntro">它将在这个目录里处理你的任务。</p></div>
<div class="field"><label class="f" for="name" data-i18n="name">项目名称</label><input type="text" id="name" value="sintbot" autocomplete="off" aria-describedby="projectRoot"><div class="hint" id="projectRoot"><span data-i18n="rootBefore">新项目保存在</span> <span class="mono" id="root"></span><span data-i18n="rootAfter"></span></div><div class="hint" id="autoNameHint" data-i18n="autoName">保持默认名称、也不选已有目录时，扫码后按群名新建文件夹，例如「张三的 SintBot」群对应文件夹「张三的-sintbot」。</div>
<details class="folder" id="folderDetails"><summary data-i18n="existingFolder">使用已有项目目录</summary><div class="folder-body"><label class="f" for="workdir" data-i18n="workdir">项目目录（绝对路径）</label><input type="text" id="workdir" placeholder="/Users/you/Projects/my-app" autocomplete="off"></div></details></div>
<div class="field"><div class="field-label" id="executorLabel" data-i18n="executor">执行器</div><div class="runners" id="providers" role="list" aria-labelledby="executorLabel" aria-live="polite"></div><p class="hint" data-i18n="modelHint">不用选择。接入后在控制台「模型 · 库」添加模型。</p></div>
<details class="folder advanced" id="advancedDetails"><summary data-i18n="advanced">组织接入选项</summary><label class="check"><input type="checkbox" id="basic"><span data-i18n="basic">我不是组织管理员</span></label><p class="hint" data-i18n="basicHint">跳过应用发布，稍后由管理员完成。</p></details>
<div class="field"><div class="field-label" id="channelLabel" data-i18n="channel">聊天平台</div><div class="seg" id="channelSeg" role="radiogroup" aria-labelledby="channelLabel"></div><select id="channel" class="native" aria-hidden="true" tabindex="-1"><option value="feishu" data-i18n="channelFeishu">飞书</option><option value="wecom" data-i18n="channelWecom">企业微信</option><option value="slack">Slack</option></select></div>
<div id="slackFields" class="hidden"><p class="hint" data-i18n="slackIntro">在 Slack 创建你自己的应用，粘贴两枚令牌，再给它发一句话就完成接入。</p>
<div class="slack-step"><span class="step-num">1</span><div><strong data-i18n="slackStep1">创建 Slack 应用</strong><p class="hint" data-i18n="slackStep1Hint">权限和事件已经填好。在打开的页面里选择工作区，点 Next，再点 Create。</p><div class="row"><input type="text" id="slackName" value="SintBot" maxlength="35" autocomplete="off" spellcheck="false" aria-label="App name"><button class="btn" id="slackCreate" type="button" data-i18n="slackCreate">在 Slack 创建应用</button></div><label class="check"><input type="checkbox" id="slackAgent"><span data-i18n="slackAgent">声明为 Slack Agent（显示 Slack 自带的「Working…」状态。不可撤销：工作区访客不能用，私信都会变成线程）</span></label></div></div>
<div class="slack-step"><span class="step-num">2</span><div><strong data-i18n="slackStep2">粘贴应用级令牌</strong><p class="hint" data-i18n="slackStep2Hint">创建后停在 Basic Information 页：往下找到 App-Level Tokens，点 Generate Token and Scopes，权限选 connections:write，生成后复制 xapp- 开头的令牌。</p><input id="slackAppToken" type="password" placeholder="xapp-…" autocomplete="off" spellcheck="false" aria-label="App-level token"><p class="hint slack-note" id="slackAppNote" role="status" aria-live="polite"></p></div></div>
<div class="slack-step"><span class="step-num">3</span><div><strong data-i18n="slackStep3">安装并粘贴 Bot Token</strong><p class="hint" data-i18n="slackStep3Hint">打开安装页，点「Install to 工作区名」，再点 Allow，然后复制 Bot User OAuth Token（xoxb- 开头）。</p><div class="row"><a class="btn" id="slackInstall" href="https://api.slack.com/apps" target="_blank" rel="noopener noreferrer" data-i18n="slackInstall">打开安装页</a><input id="slackBotToken" type="password" placeholder="xoxb-…" autocomplete="off" spellcheck="false" aria-label="Bot token"></div><p class="hint" data-i18n="slackSecretHint">两枚令牌只保存在这台 Mac，不要发到聊天里。</p></div></div>
</div>
<div class="field slack-proxy hidden" id="proxyField"><label class="f" for="slackProxy" id="proxyLabel">代理（可选）</label><input id="slackProxy" type="text" placeholder="http://127.0.0.1:7890" autocomplete="off" spellcheck="false" aria-describedby="slackProxyNote"><p class="hint" id="slackProxyNote" role="status" aria-live="polite">这台 Mac 要经代理才能访问 Slack 时填写（例如中国大陆网络），只支持 http:// 代理。它会成为 SintBot 服务的网络代理，不只给 Slack 用：其他聊天平台和执行器也经它上网（飞书和本机地址直连），以后由系统或桌面 App 启动服务时也用它。</p></div>
<div id="wecomFields" class="hidden"><p class="hint" data-i18n="wecomScanHint">用手机企业微信扫码，按提示创建机器人。</p><details class="folder" id="wecomManual"><summary data-i18n="wecomManual">已有机器人？手动填写 Bot ID 和 Secret</summary><div class="folder-body"><p class="hint" data-i18n="wecomGuide">在企业微信工作台创建智能机器人，选择 API 模式和长连接。</p><p class="hint"><a href="https://work.weixin.qq.com/" target="_blank" rel="noopener noreferrer" data-i18n="wecomOpen">打开企业微信</a></p><div class="field"><label class="f" for="wecomBotId">Bot ID</label><input id="wecomBotId" type="text" autocomplete="off" spellcheck="false"></div><div class="field"><label class="f" for="wecomSecret">Secret</label><input id="wecomSecret" type="password" autocomplete="off" spellcheck="false"><p class="hint" data-i18n="wecomSecretHint">仅保存在这台 Mac，不要发送到群里。</p></div><button class="btn" id="wecomManualStart" type="button" data-i18n="wecomStart">连接企业微信</button></div></details></div>
<div class="actions"><button class="btn primary" id="start" disabled data-i18n="start">扫码连接飞书</button><p class="action-note"><span data-i18n="teamHint">需要飞书团队身份</span> · <button type="button" class="team-how" id="teamHow" aria-expanded="false" aria-controls="teamSteps" data-i18n="teamHow">还没有？</button><span class="team-steps hidden" id="teamSteps" data-i18n="teamSteps">手机飞书：点头像 → 登录更多账号 → 创建新账号，角色选「企业/团队/组织负责人」。免费，不用认证。</span></p><button class="btn secondary" id="startLocal" disabled data-i18n="localStart">先在本机使用</button></div><div class="error" id="formErr" role="alert"></div></section>
<section class="card hidden" id="run"><div class="run-head"><h2 class="status" id="status" role="status" aria-live="polite">Preparing…</h2><button class="btn" id="cancel" data-i18n="cancel">取消</button></div><p class="run-summary" id="runSummary"></p><div class="qr" id="qr"></div><p class="hidden" id="slackOpenBox"><a class="btn" id="slackOpen" href="https://slack.com/" target="_blank" rel="noopener noreferrer" data-i18n="slackOpen">在 Slack 里打开机器人</a></p><div class="defaults hidden" id="modelDefaults"></div>
<div id="chat" class="hidden state-actions"><label class="hint" for="chatId" data-i18n="chatHint">自动建群未完成，请输入已有群 ID。</label><div class="row"><input type="text" id="chatId" placeholder="oc_…"><button class="btn primary" id="resume" data-i18n="resume">继续</button></div></div>
<div id="retry" class="hidden state-actions"><div class="row"><button class="btn" id="back" data-i18n="back">修改设置</button><button class="btn primary" id="again" data-i18n="again">重试</button></div></div>
<div id="chatBack" class="hidden state-actions"><button class="btn" id="back2" data-i18n="back2">返回项目设置</button></div>
<div id="doneBox" class="hidden"><p class="hint" data-i18n="doneHint">接入完成，正在打开控制台。</p></div>
<details class="progress-details" id="progressDetails"><summary data-i18n="progressDetails">查看接入详情</summary><div class="log" id="log"></div></details></section>
</div><footer class="footer"><span data-i18n="footerLocal">由这台 Mac 执行任务</span><span data-i18n="footerSettings">接入后可在控制台调整设置</span></footer></main>
<script>
(function(){
const $=s=>document.querySelector(s);
const translateSlack=${require('./slacknotices').translateSlackNotice.toString()};
const translateBase=${translateSetupNotice.toString()};
const translate=(value,l)=>{const slack=l==='en'?translateSlack(value):null;return slack||translateBase(value,l)};
const words={en:{instPresent:'Installed',instQueued:'Waiting to install',instInstalling:'Installing…',instDone:'Installed',instFailed:'Install failed',instRetry:'Retry',instNetwork:'could not reach the download server; check the network or proxy, then retry',instDisk:'not enough disk space',instPermission:'no permission to write to SintBot’s folder',instVerify:'installed but did not start',instIdle:'Not installed',instBackground:'Installing in the background; you can carry on with setup.',doneNoModel:'Connected. In the console, add a model under Models first; then send your first task.',localDoneNoModel:'Your configuration is saved. In the console, add a model under Models first, then try a task in the conversation in the sidebar.',slackIntro:'Create your own Slack app, paste two tokens, then send it one message to finish.',slackStep1:'Create the Slack app',slackStep1Hint:'Scopes and events are already filled in. On the page that opens, pick a workspace, choose Next, then Create.',slackCreate:'Create app in Slack',slackStep2:'Paste the app-level token',slackStep2Hint:'After creating, you land on Basic Information. Scroll to App-Level Tokens, choose Generate Token and Scopes, add the connections:write scope, generate, then copy the token that starts with xapp-.',slackStep3:'Install and paste the bot token',slackStep3Hint:'Open the install page, choose Install to your workspace, then Allow, and copy the Bot User OAuth Token (starts with xoxb-).',slackInstall:'Open install page',slackSecretHint:'Both tokens stay on this Mac. Never post them in a chat.',slackStart:'Connect Slack',slackOpen:'Open the bot in Slack',slackVerifying:'Checking both tokens with Slack.',slackWait:'Send the bot any message in Slack (a direct message, or @mention it in a channel it has been invited to) to finish.',slackWaiting:'Waiting for your message…',slackDone:'Slack is connected. Send your next task in Slack.',slackConnected:'The bot replied that the project is connected. Message it directly, or @mention it in a channel.',slackStep2Note:'Create your app and paste two tokens',slackStep3Note:'Send the bot one message to bind the project',localHintSlack:'You can also start with a local conversation and connect Slack later.',slackNeedTokens:'Paste the app-level token and the bot token first.',slackAgent:'Declare it as a Slack Agent (shows Slack’s own “Working…” status; cannot be undone: workspace guests cannot use the app, and every direct message becomes a thread)',slackProxy:'Proxy (optional)',slackProxyHint:'Fill this in when this Mac reaches Slack only through a proxy (for example on mainland-China networks). Only http:// proxies work.',proxyLabel:'Network proxy (optional)',proxyHintAll:'On a mainland-China network, model services such as Claude and ChatGPT are reached through a proxy. Only http:// proxies work. Feishu, model endpoints in China and local addresses go direct.',proxyScopeAll:'It is saved as the SintBot service’s network proxy and used whenever the service runs. Clear it if you do not need one.',proxyFoundSystem:'Filled in from this Mac’s system proxy.',proxyNoteAuth:'The system proxy asks for a user name and password, and the password cannot be read here. Enter the full proxy address yourself.',proxyNotePac:'The system proxy uses an automatic configuration script. Enter an http:// proxy address yourself.',proxyNoteSocks:'The system only has a SOCKS proxy, and SintBot needs an http:// proxy. Many proxy apps accept http on the same port: try http:// with the same address and port.',slackProxyScope:'It becomes the SintBot service’s network proxy, not only for Slack: other chat platforms and the executors also go through it (Feishu and local addresses go direct), including when the system or the desktop app starts the service later.',slackProxyFound:'Filled in with the proxy set in this Mac’s terminal; clear it if you do not need one.',slackProxyUnusable:'The terminal’s proxy is {proxy}, but SintBot can only use an http:// proxy. Many proxy apps also accept http on the same port, so you can try http:// with the same address and port.',slackProxyNeeded:'Slack could not be reached. If this Mac needs a proxy to reach Slack, enter it under Proxy (for example http://127.0.0.1:7890) and try again.',slackProxyBack:'If this Mac needs a proxy to reach Slack, choose Edit details, enter it under Proxy in the Slack step, then connect again.',wecomScanStart:'Scan to create bot',wecomScanHint:'Scan with WeCom on your phone and follow the prompts to create the bot.',wecomBotReady:'Bot created. Send it any message in WeCom (a direct chat, or @mention it in a group) to finish.',wecomManual:'Already have a bot? Enter Bot ID and Secret',wecomGroupWaiting:'Waiting for your message…',channel:'Chat platform',channelFeishu:'Feishu',channelWecom:'WeCom',wecomGuide:'In WeCom Workbench, create a smart bot in API mode and select long connection.',wecomOpen:'Open WeCom',wecomSecretHint:'Saved on this Mac only. Do not send this secret to a group.',wecomStart:'Connect WeCom',wecomWait:'Send the bot any message in WeCom (a direct chat, or @mention it in a group) to finish.',wecomDone:'WeCom is connected. Send your next task in WeCom.',wecomConnected:'The bot replied that the project is connected. Message it directly, or @mention it in a group.',wecomStep2:'Scan with WeCom to create the bot',wecomStep3:'Send the bot one message to bind the project',localHintWecom:'You can also start with a local conversation and connect WeCom later.',modelHint:'No need to choose. After setup, add a model on the console’s Models page: sign in with a Claude or ChatGPT account, or enter an API key. An executor already signed in on this Mac is used right away.',modelDefaults:'New group defaults',thinking:'thinking depth',title:'Connect your project',intro:'Choose a project and a chat platform to send tasks from your group.',step1:'Project',step2:'Connect',step3:'Ready',name:'Project name',rootBefore:'New projects are saved in',rootAfter:'',autoName:'With the default name and no existing folder chosen, the new folder is named after the group once you scan: the group “Alex’s SintBot” gets the folder “alex-sintbot”.',workdir:'Project folder (absolute path)',executor:'Executor',executorHint:'Choose if both are installed. A single available executor is selected automatically.',basic:'I am not an organization administrator',basicHint:'Skip availability changes and app publication. An administrator can finish them later.',start:'Connect Feishu',cancel:'Cancel',chatHint:'The group could not be created automatically. Create a Feishu group, add the bot, then paste its group ID (oc_…) here:',resume:'Continue',back:'Edit details',again:'Retry',back2:'Back to project details',doneHint:'Feishu is connected. Opening the console; send your first task in the new group.',noRunner:'No available executor was detected. Install Codex or Claude Code and sign in, then reopen this page.',waiting:'Waiting for scan confirmation…',preparing:'Preparing…',chat:'Create a group to continue',done:'Connected',failed:'Setup did not complete',init:'Retry initialization',launching:'Connected. Starting the console…',switching:'Opening the console…',cannotCancel:'This step cannot be cancelled yet. Please wait.',cancelling:'Cancelling at the next step boundary…',offline:'Cannot reach setup. Check that SintBot is still running, then reload this page.',handoffFailed:'The console did not become ready. Check the terminal for a startup error, then reload this page.',retryConnection:'Reload page',requestFailed:'The request failed. Please retry.',localHint:'You can also start with a local conversation and connect Feishu later.',localStart:'Use on this Mac first',localPreparing:'Setting up your conversation…',localDone:'Ready',localLaunching:'Ready. Opening the console…',localDoneHint:'Your configuration is saved. This page will open the conversation in the console; ask it to read the first line of README.',step1Note:'Choose a project folder',step2Note:'Confirm with Feishu on your phone',step3Note:'Create a group and send a task',localStep2Note:'Nothing to connect for a conversation on this Mac',localStep3Note:'Send tasks from the conversation in the console',projectHeading:'Project settings',projectIntro:'Tasks run in this project folder.',existingFolder:'Use an existing project folder',advanced:'Organization options',teamHint:'Needs a Feishu team account',teamHow:'No team yet?',teamSteps:'In Feishu on your phone: tap your avatar, then Log in to more accounts, then Create new account, and choose the company, team or organization lead role. Free, no verification.',rescan:'Scan again',appearance:'Appearance',systemTheme:'System',lightTheme:'Light',darkTheme:'Dark',footerLocal:'Tasks run on this Mac',footerSettings:'Adjust settings later in the console',progressDetails:'Connection details',scanHint:'Scan with Feishu on your phone and confirm.',progressHint:'Keep this window open while setup finishes.',localProgressHint:'Preparing your project and local conversation.'},
zh:{instPresent:'已安装',instQueued:'等待安装',instInstalling:'正在安装…',instDone:'已安装',instFailed:'安装失败',instRetry:'重试',instNetwork:'连不上下载服务器，检查网络或代理后重试',instDisk:'磁盘空间不足',instPermission:'没有权限写入 SintBot 的目录',instVerify:'装好了但没能运行',instIdle:'未安装',instBackground:'正在后台安装，不影响继续接入。',doneNoModel:'接入完成。进入控制台后先在「模型 · 库」添加一个模型，再发第一条任务。',localDoneNoModel:'配置已写好。进入控制台后先在「模型 · 库」添加一个模型，再点开侧栏里的本机对话试一句。',slackIntro:'在 Slack 创建你自己的应用，粘贴两枚令牌，再给它发一句话就完成接入。',slackStep1:'创建 Slack 应用',slackStep1Hint:'权限和事件已经填好。在打开的页面里选择工作区，点 Next，再点 Create。',slackCreate:'在 Slack 创建应用',slackStep2:'粘贴应用级令牌',slackStep2Hint:'创建后停在 Basic Information 页：往下找到 App-Level Tokens，点 Generate Token and Scopes，权限选 connections:write，生成后复制 xapp- 开头的令牌。',slackStep3:'安装并粘贴 Bot Token',slackStep3Hint:'打开安装页，点「Install to 工作区名」，再点 Allow，然后复制 Bot User OAuth Token（xoxb- 开头）。',slackInstall:'打开安装页',slackSecretHint:'两枚令牌只保存在这台 Mac，不要发到聊天里。',slackStart:'连接 Slack',slackOpen:'在 Slack 里打开机器人',slackVerifying:'正在向 Slack 验证两枚令牌。',slackWait:'在 Slack 里给机器人发一句话（私聊，或在已邀请它的频道里 @它）即可完成接入。',slackWaiting:'等待你的消息…',slackDone:'Slack 已接入，在 Slack 里发送下一条任务。',slackConnected:'机器人已回复「已连接项目」。私聊直接发任务，频道里 @它。',slackStep2Note:'创建应用并粘贴两枚令牌',slackStep3Note:'给机器人发一句话，绑定项目',localHintSlack:'也可以先在本机对话，之后再接 Slack。',slackNeedTokens:'请先粘贴应用级令牌和 Bot Token。',slackAgent:'声明为 Slack Agent（显示 Slack 自带的「Working…」状态。不可撤销：工作区访客不能用，私信都会变成线程）',slackProxy:'代理（可选）',slackProxyHint:'这台 Mac 要经代理才能访问 Slack 时填写（例如中国大陆网络），只支持 http:// 代理。',proxyLabel:'网络代理（可选）',proxyHintAll:'国内网络访问 Claude、ChatGPT 这类模型服务要经代理，只支持 http:// 代理。飞书、国产模型和本机地址直连。',proxyScopeAll:'它会保存为 SintBot 服务的网络代理，服务每次运行都使用；不需要就清空。',proxyFoundSystem:'已填入这台 Mac 的系统代理。',proxyNoteAuth:'系统代理需要用户名和密码，这里读不到密码，请手动填写完整的代理地址。',proxyNotePac:'系统代理用的是自动配置脚本，请手动填一个 http:// 代理地址。',proxyNoteSocks:'系统只设了 SOCKS 代理，SintBot 只能用 http:// 代理。很多代理软件的同一个端口也收 http，可以试试 http:// 加同样的地址和端口。',slackProxyScope:'它会成为 SintBot 服务的网络代理，不只给 Slack 用：其他聊天平台和执行器也经它上网（飞书和本机地址直连），以后由系统或桌面 App 启动服务时也用它。',slackProxyFound:'已填入这台 Mac 终端里设置的代理；不需要就清空。',slackProxyUnusable:'终端里的代理是 {proxy}，SintBot 只能用 http:// 代理。很多代理软件的同一个端口也收 http，可以试试 http:// 加同样的地址和端口。',slackProxyNeeded:'没有连上 Slack。这台 Mac 要经代理访问 Slack 时，在「代理」里填上地址（例如 http://127.0.0.1:7890）再试。',slackProxyBack:'这台 Mac 要经代理访问 Slack 的话，点「返回修改」，在 Slack 步骤的「代理」里填上地址再连接。',wecomScanStart:'扫码创建机器人',wecomScanHint:'用手机企业微信扫码，按提示创建机器人。',wecomBotReady:'机器人已创建。在企业微信里给它发一句话（单聊，或在群里 @它）即可完成接入。',wecomManual:'已有机器人？手动填写 Bot ID 和 Secret',wecomGroupWaiting:'等待你的消息…',channel:'聊天平台',channelFeishu:'飞书',channelWecom:'企业微信',wecomGuide:'在企业微信工作台创建智能机器人，选择 API 模式和长连接。',wecomOpen:'打开企业微信',wecomSecretHint:'仅保存在这台 Mac，不要发送到群里。',wecomStart:'连接企业微信',wecomWait:'在企业微信里给机器人发一句话（单聊，或在群里 @它）即可完成接入。',wecomDone:'企业微信已接入，在企业微信里发送下一条任务。',wecomConnected:'机器人已回复「已连接项目」。单聊直接发任务，群里 @它。',wecomStep2:'用手机企业微信扫码创建机器人',wecomStep3:'给机器人发一句话，绑定项目',localHintWecom:'也可以先在本机对话，之后再接企业微信。',modelHint:'不用选择。接入后在控制台「模型 · 库」添加模型：用 Claude 账号、ChatGPT 账号登录，或填一个 API Key 都可以；这台 Mac 上已登录的执行器会直接用上。',modelDefaults:'新群默认',thinking:'思考深度',title:'连接你的项目',intro:'选好项目和聊天平台，就能在群里交代任务。',step1:'配置项目',step2:'连接平台',step3:'开始使用',name:'项目名称',rootBefore:'新项目保存在',rootAfter:'',autoName:'保持默认名称、也不选已有目录时，扫码后按群名新建文件夹，例如「张三的 SintBot」群对应文件夹「张三的-sintbot」。',workdir:'项目目录（绝对路径）',executor:'执行器',executorHint:'两个都装了才需要选；只装了一个会自动用它。',basic:'我不是组织管理员',basicHint:'跳过可用范围调整与应用发布，稍后由管理员完成。',start:'扫码连接飞书',cancel:'取消',chatHint:'自动建群没有成功。请在飞书里手动建一个群，把机器人拉进去，复制群 ID（oc_…）粘贴到这里继续：',resume:'继续',back:'返回修改',again:'重试',back2:'返回项目设置',doneHint:'飞书已接入，正在打开控制台；去新群里交代第一条任务吧。',noRunner:'未检测到可用执行器，请先安装 Codex 或 Claude Code 并登录，再重新打开此页面。',waiting:'等待扫码确认…',preparing:'正在准备…',chat:'需要你手动建群',done:'接入完成',failed:'接入没有完成',init:'重试初始化',launching:'接入完成，正在启动控制台…',switching:'正在切换到控制台…',cannotCancel:'现在这一步不能取消，请稍等。',cancelling:'正在取消，等待当前步骤结束…',offline:'暂时无法连接接入页。请确认 SintBot 仍在运行，然后刷新页面。',handoffFailed:'控制台未能就绪，请查看终端中的启动错误后刷新页面。',retryConnection:'刷新页面',requestFailed:'请求失败，请重试。',localHint:'也可以先在本机对话，之后再接飞书。',localStart:'先在本机使用',localPreparing:'正在准备本机对话…',localDone:'准备好了',localLaunching:'准备好了，正在打开控制台…',localDoneHint:'配置已写好。这一页几秒后会切到控制台里的本机对话；发「读取 README 第一行」试试。',step1Note:'选择工作目录',step2Note:'用手机飞书确认授权',step3Note:'自动建群，发送第一条任务',localStep2Note:'本机对话不用连接平台',localStep3Note:'在控制台的本机对话里发任务',projectHeading:'项目设置',projectIntro:'它将在这个目录里处理你的任务。',existingFolder:'使用已有项目目录',advanced:'组织接入选项',teamHint:'需要飞书团队身份',teamHow:'还没有？',teamSteps:'手机飞书：点头像 → 登录更多账号 → 创建新账号，角色选「企业/团队/组织负责人」。免费，不用认证。',rescan:'重新扫码',appearance:'外观',systemTheme:'跟随系统',lightTheme:'亮色',darkTheme:'暗色',footerLocal:'由这台 Mac 执行任务',footerSettings:'接入后可在控制台调整设置',progressDetails:'查看接入详情',scanHint:'用手机飞书扫描二维码，并确认授权。',progressHint:'正在完成接入，请保持窗口打开。',localProgressHint:'正在准备项目和本机对话。'}};
let lang='en';try{const saved=localStorage.getItem('sbot-lang');lang=saved==='zh'||saved==='en'?saved:(navigator.language||'').toLowerCase().startsWith('zh')?'zh':'en'}catch(e){lang=(navigator.language||'').toLowerCase().startsWith('zh')?'zh':'en'}
const t=k=>words[lang][k]??k;
const api=async(p,b,ms=5000)=>{const r=await fetch(p,b?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b),signal:AbortSignal.timeout(ms)}:{cache:'no-store',signal:AbortSignal.timeout(ms)});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||String(r.status));return j};
let last=null,timer=null,formError='',actionError='',actionKey='',polling=false,handoffStarted=false;
function displayError(error){return translate(error&&error.message||String(error),lang)||t('requestFailed')}
// No executor is chosen here: both are listed with their install state; missing ones install in the background.
function renderForm(st){$('#root').textContent=st.defaults.projectsRoot;$('#start').disabled=false;$('#startLocal').disabled=false;renderRunners(st)}
let runnersSig='';function renderRunners(st){const box=$('#providers');if(!box)return;const inst=st.installs||null;const rows=['claude','codex'].map(n=>{const ph=inst&&inst[n]?inst[n].phase:'idle',reason=inst&&inst[n]?inst[n].reason:'',have=!!(st.runners&&st.runners[n]);const kind=ph==='installing'||ph==='queued'?'busy':ph==='failed'?'bad':have||ph==='done'||ph==='present'?'ok':'idle';const text=kind==='busy'?t(ph==='queued'?'instQueued':'instInstalling'):kind==='bad'?t('instFailed')+(reason&&reason!=='other'?(lang==='zh'?'：':': ')+t('inst'+reason[0].toUpperCase()+reason.slice(1)):''):kind==='ok'?t('instPresent'):t('instIdle');return{n,kind,text,canInstall:!!inst&&(kind==='bad'||kind==='idle')}});const sig=lang+JSON.stringify(rows);if(sig===runnersSig)return;runnersSig=sig;box.replaceChildren();for(const r of rows){const el=document.createElement('div');el.className='runner '+r.kind;el.setAttribute('role','listitem');const dot=document.createElement('span');dot.className='rdot';const nm=document.createElement('span');nm.className='nm';nm.textContent=r.n==='claude'?'Claude Code':'Codex';const stx=document.createElement('span');stx.className='st';stx.textContent=r.text;el.append(dot,nm,stx);if(r.canInstall){const b=document.createElement('button');b.type='button';b.className='btn';b.textContent=t('instRetry');b.onclick=async()=>{b.disabled=true;try{const res=await api('/api/setup/install',{names:[r.n]});if(res.state){last=res.state;renderRunners(res.state)}}catch(e){b.disabled=false}};el.appendChild(b)}box.appendChild(el)}}
// A reload mid-setup shows the steps of the platform being connected, not the picker's language default.
function restore(st){if(st.phase!=='form'&&$('#channel').querySelector('option[value="'+st.mode+'"]')){$('#channel').value=st.mode;channelTouched=true;updateChannel();renderSeg()}if(!st.input)return;$('#name').value=st.input.name||'sintbot';$('#workdir').value=st.input.workdir||'';$('#basic').checked=!!st.input.basic;if(st.input.workdir)$('#folderDetails').open=true;if(st.input.basic)$('#advancedDetails').open=true;if(st.input.provider){const r=document.querySelector('input[name=prov][value="'+st.input.provider+'"]');if(r)r.checked=true}paintAutoName()}
function render(st){if(st.phase==='form')renderRunners(st);if(st.phase==='done'){$('#wecomSecret').value='';$('#slackAppToken').value='';$('#slackBotToken').value=''}const previous=last?.phase;last=st;paintSteps();const phaseStep=st.phase==='form'?0:st.mode==='local'||st.phase==='done'||st.appId||(st.mode==='slack'&&st.slackStep==='message')?2:1;document.querySelectorAll('.steps li').forEach((el,i)=>{el.classList.toggle('active',i===phaseStep);el.classList.toggle('complete',i<phaseStep)});if(st.phase!=='running')actionKey='';const running=st.phase!=='form';$('#form').classList.toggle('hidden',running);$('#run').classList.toggle('hidden',!running);$('#formErr').textContent=formError?translate(formError,lang):'';if(!running)return;
 const local=st.mode==='local',wecom=st.mode==='wecom',slack=st.mode==='slack';const openSlack=slack&&st.phase==='running'&&st.slackOpen&&st.slackOpen.web;$('#slackOpenBox').classList.toggle('hidden',!openSlack);if(openSlack)$('#slackOpen').href=st.slackOpen.web;$('#runSummary').textContent=st.phase==='failed'?translate(st.notice||st.lines.at(-1)||'',lang)+(slack&&st.slackNetwork?' '+t('slackProxyBack'):''):st.phase==='done'&&!slack&&!wecom?'':t(slack?(st.phase==='done'?'slackConnected':st.slackStep==='message'?'slackWait':'slackVerifying'):wecom?(st.phase==='done'?'wecomConnected':st.wecomStep==='scan'?'wecomScanHint':st.input&&st.input.wecomScan?'wecomBotReady':'wecomWait'):local?'localProgressHint':st.qr?'scanHint':'progressHint');$('#runSummary').classList.toggle('hidden',!$('#runSummary').textContent);if((st.phase==='failed'&&previous!=='failed')||actionError||actionKey)$('#progressDetails').open=true;$('#status').textContent=t(st.phase==='running'?(local?'localPreparing':st.qr?'waiting':wecom&&st.wecomStep==='group'?'wecomGroupWaiting':slack&&st.slackStep==='message'?'slackWaiting':'preparing'):st.phase==='waitingChat'?'chat':st.phase==='done'?(local?'localDone':'done'):'failed');
 const dh=document.querySelector('#doneBox [data-i18n]');if(dh){dh.dataset.i18n=!st.modelDefaults?(local?'localDoneNoModel':'doneNoModel'):slack?'slackDone':wecom?'wecomDone':local?'localDoneHint':'doneHint';dh.textContent=t(dh.dataset.i18n)}
 $('#modelDefaults').classList.toggle('hidden',!st.modelDefaults);$('#modelDefaults').textContent=st.modelDefaults?t('modelDefaults')+': '+(st.modelDefaults.name||st.modelDefaults.model)+' · '+t('thinking')+': '+st.modelDefaults.effort:'';
 $('#status').className='status '+st.phase;$('#qr').innerHTML=st.phase==='running'&&st.qr?st.qr:'';$('#log').textContent=st.lines.map(l=>translate(l,lang)).concat(actionKey?[t(actionKey)]:actionError?[translate(actionError,lang)]:[]).join('\n');$('#log').scrollTop=1e9;
 $('#cancel').classList.toggle('hidden',st.phase!=='running');$('#chat').classList.toggle('hidden',st.phase!=='waitingChat');$('#chatBack').classList.toggle('hidden',st.phase!=='waitingChat');$('#retry').classList.toggle('hidden',st.phase!=='failed');$('#doneBox').classList.toggle('hidden',st.phase!=='done');$('#again').textContent=t(st.initOnly?'init':st.mode==='feishu'&&st.rescan?'rescan':'again')}
const ICON={globe:'<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="butt" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0"/><path d="M3.6 9h16.8"/><path d="M3.6 15h16.8"/><path d="M11.5 3a17 17 0 0 0 0 18"/><path d="M12.5 3a17 17 0 0 1 0 18"/></g></svg>',sun:'<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="butt" stroke-linejoin="round"><path d="M8 12a4 4 0 1 0 8 0a4 4 0 1 0 -8 0"/><path d="M3 12h1m8 -9v1m8 8h1m-9 8v1m-6.4 -15.4l.7 .7m12.1 -.7l-.7 .7m0 11.4l.7 .7m-12.1 -.7l-.7 .7"/></g></svg>',moon:'<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="butt" stroke-linejoin="round"><path d="M12 3c.132 0 .263 0 .393 0a7.5 7.5 0 0 0 7.92 12.446a9 9 0 1 1 -8.313 -12.454l0 .008"/></g></svg>',monitor:'<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="butt" stroke-linejoin="round"><path d="M3 5a1 1 0 0 1 1 -1h16a1 1 0 0 1 1 1v10a1 1 0 0 1 -1 1h-16a1 1 0 0 1 -1 -1v-10"/><path d="M7 20h10"/><path d="M9 16v4"/><path d="M15 16v4"/></g></svg>',chev:'<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="butt" stroke-linejoin="round"><path d="M6 9l6 6l6 -6"/></g></svg>',check:'<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="butt" stroke-linejoin="round"><path d="M5 12l5 5l10 -10"/></g></svg>'};
// The native select stays the source of truth; the picker is its designed face (button + listbox, keyboard included).
const pickers=[];function makePicker(sel,iconOf,label){const wrap=document.createElement('div');wrap.className='picker';const btn=document.createElement('button');btn.type='button';btn.className='picker-btn';btn.setAttribute('aria-haspopup','listbox');btn.setAttribute('aria-expanded','false');const menu=document.createElement('ul');menu.className='picker-menu';menu.setAttribute('role','listbox');menu.hidden=true;menu.id=sel.id+'Menu';btn.setAttribute('aria-controls',menu.id);wrap.append(btn,menu);sel.after(wrap);let cur=-1;const items=()=>[...menu.children];const close=focus=>{menu.hidden=true;wrap.classList.remove('open');btn.setAttribute('aria-expanded','false');if(focus)btn.focus()};const choose=v=>{if(sel.value!==v){sel.value=v;sel.dispatchEvent(new Event('change'))}sync();close(true)};const mark=i=>{const li=items();cur=(i+li.length)%li.length;li.forEach((x,j)=>x.classList.toggle('cur',j===cur));li[cur]?.focus()};const open=()=>{sync();menu.hidden=false;wrap.classList.add('open');btn.setAttribute('aria-expanded','true');mark(Math.max(0,sel.selectedIndex))};const sync=()=>{const o=sel.options[sel.selectedIndex];btn.innerHTML=(iconOf(sel.value)||'')+'<span class="lbl"></span>'+ICON.chev;btn.querySelector('.lbl').textContent=o?o.textContent:'';btn.setAttribute('aria-label',label()+': '+(o?o.textContent:''));menu.setAttribute('aria-label',label());menu.replaceChildren(...[...sel.options].map(op=>{const li=document.createElement('li');li.setAttribute('role','option');li.tabIndex=-1;li.dataset.v=op.value;li.setAttribute('aria-selected',String(op.value===sel.value));const span=document.createElement('span');span.textContent=op.textContent;li.append(span);li.insertAdjacentHTML('beforeend',ICON.check);li.onclick=()=>choose(op.value);return li}))};btn.onclick=()=>menu.hidden?open():close(false);btn.onkeydown=e=>{if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();open()}};menu.onkeydown=e=>{if(e.key==='ArrowDown'){e.preventDefault();mark(cur+1)}else if(e.key==='ArrowUp'){e.preventDefault();mark(cur-1)}else if(e.key==='Home'){e.preventDefault();mark(0)}else if(e.key==='End'){e.preventDefault();mark(-1)}else if(e.key==='Enter'||e.key===' '){e.preventDefault();const li=items()[cur];if(li)choose(li.dataset.v)}else if(e.key==='Escape'||e.key==='Tab'){if(e.key==='Escape')e.preventDefault();close(e.key==='Escape')}};document.addEventListener('pointerdown',e=>{if(!wrap.contains(e.target)&&!menu.hidden)close(false)});pickers.push(sync);sync()}
function syncPickers(){pickers.forEach(f=>f())}
makePicker($('#theme'),v=>v==='dark'?ICON.moon:v==='light'?ICON.sun:ICON.monitor,()=>t('appearance'));makePicker($('#language'),()=>ICON.globe,()=>'Language');
// The chat platform is a segmented control over the hidden select (three short choices, all visible at once).
function renderSeg(){const sel=$('#channel'),box=$('#channelSeg');if(!box)return;box.replaceChildren(...[...sel.options].map(op=>{const b=document.createElement('button');b.type='button';b.setAttribute('role','radio');b.dataset.v=op.value;b.textContent=op.textContent;const on=op.value===sel.value;b.setAttribute('aria-checked',String(on));b.tabIndex=on?0:-1;b.onclick=()=>pickChannel(op.value,false);return b}))}
function pickChannel(v,focus){const sel=$('#channel');if(sel.value!==v){sel.value=v;channelTouched=true;updateChannel()}renderSeg();if(focus)$('#channelSeg [aria-checked=true]')?.focus()}
$('#channelSeg').addEventListener('keydown',e=>{const keys={ArrowRight:1,ArrowDown:1,ArrowLeft:-1,ArrowUp:-1};if(!(e.key in keys))return;e.preventDefault();const opts=[...$('#channel').options].map(o=>o.value),i=opts.indexOf($('#channel').value);pickChannel(opts[(i+keys[e.key]+opts.length)%opts.length],true)});
function setLanguage(value){lang=value==='zh'?'zh':'en';$('#language').value=lang;document.documentElement.lang=lang==='zh'?'zh-CN':'en';document.title='SintBot · '+(lang==='zh'?'项目接入':'Project setup');document.querySelectorAll('[data-i18n]').forEach(el=>{el.textContent=t(el.dataset.i18n)});if(last){renderForm(last);render(last)}orderChannels();updateChannel();renderSeg();syncPickers();try{localStorage.setItem('sbot-lang',lang)}catch(e){}}
$('#language').onchange=()=>setLanguage($('#language').value);setLanguage(lang);
const media=matchMedia('(prefers-color-scheme:dark)');let theme='system';try{theme=localStorage.getItem('sbot-theme')||'system'}catch(e){}
function applyTheme(){document.documentElement.dataset.theme=theme==='system'?(media.matches?'dark':'light'):theme;$('#theme').value=theme;syncPickers()}
if(!['system','light','dark'].includes(theme))theme='system';applyTheme();media.addEventListener('change',applyTheme);$('#theme').onchange=()=>{theme=$('#theme').value;try{localStorage.setItem('sbot-theme',theme)}catch(e){}applyTheme()};
// A valid console response must be HTML without the setup marker. A failed
// request can mean normal handoff or a stopped process; the wait is bounded.
async function handoff(){if(handoffStarted)return;handoffStarted=true;clearInterval(timer);$('#status').textContent=t(last?.phase==='done'?(last.mode==='local'?'localLaunching':'launching'):'switching');for(let i=0;i<60;i++){try{const r=await fetch('/',{cache:'no-store',signal:AbortSignal.timeout(3000)});if(r.ok&&/text\/html/.test(r.headers.get('content-type')||'')){const html=await r.text();if(!html.includes('data-sintbot-setup=')&&html.includes('<html')){location.replace('/');return}}}catch(e){}await new Promise(r=>setTimeout(r,2000))}actionError=t('handoffFailed');$('#progressDetails').open=true;$('#status').textContent=t('failed');$('#status').className='status failed';$('#log').textContent+='\n'+actionError;const reload=document.createElement('button');reload.className='btn';reload.textContent=t('retryConnection');reload.onclick=()=>location.reload();$('#run').appendChild(reload)}
let gone=0;async function poll(){if(polling||handoffStarted)return;polling=true;try{const st=await api('/api/setup/state');if(!st.phase){await handoff();return}gone=0;if(!last){renderForm(st);restore(st)}formError='';render(st);if(st.phase==='done')void handoff()}catch(e){if(last&&last.phase!=='form'&&++gone>=2)void handoff();else if(!last||last.phase==='form'){formError=t('offline');$('#formErr').textContent=formError}}finally{polling=false}}
async function start(extra){formError='';actionError='';actionKey='';$('#formErr').textContent='';const prov=document.querySelector('input[name=prov]:checked');const input={name:$('#name').value.trim(),workdir:$('#workdir').value.trim(),provider:prov?prov.value:'',...proxyInput('feishu'),basic:$('#basic').checked,lang,...extra};if(autoNamed())input.autoDir=true;
 try{const r=await api('/api/setup/start',input);render(r.state)}catch(e){formError=e.message;actionError=e.message;if(last)render(last);else $('#formErr').textContent=displayError(e)}}
async function startLocal(){formError='';actionError='';actionKey='';$('#formErr').textContent='';const prov=document.querySelector('input[name=prov]:checked');
 try{const r=await api('/api/setup/local',{name:$('#name').value.trim(),workdir:$('#workdir').value.trim(),provider:prov?prov.value:'',...proxyInput('local')});render(r.state)}catch(e){formError=e.message;actionError=e.message;if(last)render(last);else $('#formErr').textContent=displayError(e)}}
// The proxy found in this Mac's terminal (masked) prefills the Slack step once; the person may change or clear it.
var proxyInfo=null,proxyTouched=false;function proxyShown(){const ch=$('#channel').value;return proxyInfo&&Array.isArray(proxyInfo.platforms)?proxyInfo.platforms.includes(ch):ch==='slack'}
const PROXY_NOTES={'system-auth':'proxyNoteAuth','system-pac':'proxyNotePac','system-socks':'proxyNoteSocks'};
function paintProxyNote(){const el=$('#slackProxyNote');if(!el)return;const slack=$('#channel').value==='slack',gap=lang==='zh'?'':' ',P=proxyInfo,v=$('#slackProxy').value.trim();$('#proxyField').classList.toggle('hidden',!proxyShown());$('#proxyLabel').textContent=t(slack?'slackProxy':'proxyLabel');const scope=gap+t(slack?'slackProxyScope':'proxyScopeAll');el.textContent=P&&P.shown&&v===P.shown?t(P.source==='system'?'proxyFoundSystem':'slackProxyFound')+scope:P&&P.unusable&&!v?t('slackProxyUnusable').replace('{proxy}',P.unusable):P&&PROXY_NOTES[P.note]&&!v?t(PROXY_NOTES[P.note]):t(slack?'slackProxyHint':'proxyHintAll')+scope}
// The proxy line as a start request carries it: only where the line is shown for that platform.
function proxyInput(mode){const on=proxyInfo&&Array.isArray(proxyInfo.platforms)?proxyInfo.platforms.includes(mode):mode==='slack';return on&&!$('#proxyField').classList.contains('hidden')?{proxy:$('#slackProxy').value.trim()}:{}}
// Feishu names a folder left at the default after the group (see argvFor).
function autoNamed(){const n=$('#name').value.trim();return !$('#workdir').value.trim()&&(n===''||n==='sintbot')}
function paintAutoName(){$('#autoNameHint').classList.toggle('hidden',$('#channel').value!=='feishu'||!autoNamed())}
$('#name').addEventListener('input',paintAutoName);$('#workdir').addEventListener('input',paintAutoName);
function updateChannel(){paintProxyNote();paintAutoName();const wecom=$('#channel').value==='wecom',slack=$('#channel').value==='slack';$('#wecomFields').classList.toggle('hidden',!wecom);$('#slackFields').classList.toggle('hidden',!slack);$('.advanced').classList.toggle('hidden',wecom||slack);$('.action-note').classList.toggle('hidden',wecom||slack);$('#start').textContent=t(slack?'slackStart':wecom?'wecomScanStart':'start');paintSteps()}
// The left column follows a run in progress: a conversation on this Mac has no platform to connect, whatever the picker shows.
function paintSteps(){const local=!!last&&last.phase!=='form'&&last.mode==='local',v=$('#channel').value,wecom=!local&&v==='wecom',slack=!local&&v==='slack';document.querySelector('[data-i18n=step2Note]').textContent=t(local?'localStep2Note':slack?'slackStep2Note':wecom?'wecomStep2':'step2Note');document.querySelector('[data-i18n=step3Note]').textContent=t(local?'localStep3Note':slack?'slackStep3Note':wecom?'wecomStep3':'step3Note');const lh=document.querySelector('[data-i18n=localHint]');if(lh){lh.textContent=t(slack?'localHintSlack':wecom?'localHintWecom':'localHint');lh.classList.toggle('hidden',local)}}
// English readers mostly work in Slack, so it leads the list and is the default there; in Chinese, Feishu leads.
// A platform the person has picked is never changed by switching language.
var channelTouched=false;function orderChannels(){const sel=$('#channel'),order=lang==='en'?['slack','feishu','wecom']:['feishu','wecom','slack'],current=sel.value;for(const value of order){const option=sel.querySelector('option[value='+value+']');if(option)sel.appendChild(option)}sel.value=channelTouched?current:order[0];renderSeg()}
$('#channel').onchange=()=>{channelTouched=true;updateChannel()};
async function startWecom(scan){formError='';actionError='';actionKey='';const prov=document.querySelector('input[name=prov]:checked');const input={name:$('#name').value.trim(),workdir:$('#workdir').value.trim(),provider:prov?prov.value:'',...proxyInput('wecom')};if(scan)input.scan=true;else{input.botId=$('#wecomBotId').value.trim();input.secret=$('#wecomSecret').value}try{const r=await api('/api/setup/wecom',input);render(r.state)}catch(e){formError=e.message;actionError=e.message;if(last)render(last);else $('#formErr').textContent=displayError(e)}}
$('#wecomManualStart').onclick=()=>startWecom(false);
function slackNote(text,bad){const el=$('#slackAppNote');el.textContent=text;el.classList.toggle('bad',!!bad)}
function proxyBad(bad){$('.slack-proxy').classList.toggle('bad',!!bad);if(bad)$('#slackProxy').focus()}
let slackChecking=false;async function slackCheckApp(){const appToken=$('#slackAppToken').value.trim();if(!appToken||slackChecking)return;slackChecking=true;proxyBad(false);try{const r=await api('/api/setup/slack/verify',{appToken,proxy:$('#slackProxy').value.trim()},40000);slackNote(translate(r.notice,lang)+(r.network?' '+t('slackProxyNeeded'):''),!r.ok);if(r.network||r.proxy)proxyBad(true);if(r.ok&&r.links)$('#slackInstall').href=r.links.install}catch(e){const timedOut=e&&(e.name==='TimeoutError'||e.name==='AbortError');slackNote(timedOut?t('slackProxyNeeded'):displayError(e),true);if(timedOut)proxyBad(true)}finally{slackChecking=false}}
$('#slackAppToken').addEventListener('paste',()=>setTimeout(slackCheckApp,0));$('#slackAppToken').addEventListener('change',slackCheckApp);
$('#slackProxy').addEventListener('input',()=>{proxyTouched=true;proxyBad(false);paintProxyNote()});$('#slackProxy').addEventListener('change',()=>{if($('#slackAppToken').value.trim())void slackCheckApp()});
fetch('/api/setup/proxy',{cache:'no-store',signal:AbortSignal.timeout(5000)}).then(r=>r.json()).then(info=>{proxyInfo=info||null;if(proxyInfo&&proxyInfo.shown&&!proxyTouched&&!$('#slackProxy').value.trim())$('#slackProxy').value=proxyInfo.shown;paintProxyNote()}).catch(()=>{});
// The window is opened in the click itself and pointed at the link afterwards: a window opened after the request returns is blocked as a popup.
$('#slackCreate').onclick=async()=>{const w=window.open('about:blank','_blank');try{const r=await fetch('/api/setup/slack/manifest?name='+encodeURIComponent($('#slackName').value.trim())+($('#slackAgent').checked?'&agentView=1':''),{cache:'no-store',signal:AbortSignal.timeout(5000)}).then(x=>x.json());if(w)w.location.href=r.createUrl;else location.href=r.createUrl;slackNote(translate(r.hint,lang),false)}catch(e){if(w)w.close();slackNote(displayError(e),true)}};
async function startSlack(){formError='';actionError='';actionKey='';$('#formErr').textContent='';const prov=document.querySelector('input[name=prov]:checked');const input={name:$('#name').value.trim(),workdir:$('#workdir').value.trim(),provider:prov?prov.value:'',appToken:$('#slackAppToken').value.trim(),botToken:$('#slackBotToken').value.trim(),proxy:$('#slackProxy').value.trim()};if(!(last&&last.mode==='slack'&&last.phase==='failed')&&(!input.appToken||!input.botToken)){$('#formErr').textContent=t('slackNeedTokens');return}try{const r=await api('/api/setup/slack',input);render(r.state)}catch(e){formError=e.message;actionError=e.message;if(last)render(last);else $('#formErr').textContent=displayError(e)}}
$('#startLocal').onclick=startLocal;
$('#start').onclick=()=>$('#channel').value==='slack'?startSlack():$('#channel').value==='wecom'?startWecom(true):start({});$('#teamHow').onclick=()=>{const open=!$('#teamSteps').classList.toggle('hidden');$('#teamHow').setAttribute('aria-expanded',String(open))};
$('#again').onclick=()=>(last&&last.mode==='slack'?startSlack():last&&last.mode==='wecom'?startWecom(!!(last.input&&last.input.wecomScan)):last&&last.mode==='local'?startLocal():start({}));$('#resume').onclick=()=>start({chatId:$('#chatId').value.trim()});
$('#cancel').onclick=async()=>{try{const r=await api('/api/setup/cancel',{});actionKey=r.ok?'cancelling':'cannotCancel';render(last)}catch(e){actionError=e.message;render(last)}};
const back=async()=>{try{await api('/api/setup/reset',{});formError='';actionError='';actionKey='';render(await api('/api/setup/state'))}catch(e){actionError=e.message;render(last)}};$('#back').onclick=back;$('#back2').onclick=back;
api('/api/setup/state').then(st=>{renderForm(st);restore(st);render(st)}).catch(e=>{formError=t('offline');$('#formErr').textContent=formError});timer=setInterval(poll,1500);
})();
</script></body></html>`
}

module.exports = { createSetupServer, createSetupSession, probeRunners, setupPage, svgOf, translateSetupNotice }
