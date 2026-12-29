'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createUiServer } = require('./ui/serverbase')
const { START_PATH, CALLBACK_PATH } = require('./ui/feishulogin')
const { assertJournalScope } = require('./c2install')
const { createDurableConsoleSay } = require('./consolesay')
const { isLocalChatId, LocalChatError } = require('./platform/local')
const { taskId } = require('./core/enginecheckpoint')
const { createC2ChatFacts } = require('./c2chatfacts')

// A host facade over existing v2 authorities, not a second execution engine.
// The allowlist applies after the existing console's authentication boundary.
const READ_PATHS = ['/api/wecom/chats', '/api/wecom/attach', '/api/feishu/attach', '/api/slack/channels', '/api/slack/attach', '/api/slack/manifest', '/api/slack/proxy', '/api/state', '/api/events', '/api/inbox', '/api/activity', '/api/activity/detail',
  // A page of one conversation's record (src/ui/conversations.js), as the core draws it.
  '/api/conversation',
  // A file the console gave with a message, by id, and how much a conversation's files take (src/ui/uploads.js).
  '/api/upload', '/api/uploads',
  // An image a message names that did not come from the console (src/ui/media.js).
  '/api/media',
  '/api/codex/models', '/api/usage',
  // The overview's model usage card, from the usage caches.
  '/api/usage/view',
  // The overview's disk and memory line; reads this machine, writes nothing.
  '/api/machine/view',
  '/api/plugins', '/api/fs/listdir',
  '/api/feishu/admin-candidates', '/api/feishu/org-users', '/api/feishu/resolve-contact',
  '/api/feishu/chats', '/api/feishu/chat-members', '/api/update', '/api/claude/models',
  '/api/groups/model-options',
  // Version of the Codex program on this machine (model card).
  '/api/codex/cli',
  // Version of the Claude Code program on this machine (Claude subscription card).
  '/api/claude/cli',
  // Progress of an account sign-in started from the model library.
  '/api/runner-login',
  // The live model list of a saved key-route card (src/providers.js); writes nothing.
  '/api/providers/models',
  // The console's own conversations (src/platform/local.js).
  '/api/local/history',
  // Counts only, for the desktop shell: also answered to a loopback request
  // without credentials (see serverbase).
  '/api/shell/activity',
  // Scheduled tasks of one conversation (src/scheduleservice.js).
  '/api/schedules',
  // The first-use card (src/firstuse.js): reads the local record only.
  '/api/first-use',
  START_PATH, CALLBACK_PATH]
// The robot browser (src/botbrowser.js), only in a run that has one (a Mac):
// Settings' card and switch, and taking over its pages (src/ui/browserroutes.js;
// a link is made by an admin or by a turn on this machine, a member claims it once).
const BROWSER_READ_PATHS = ['/api/robot-browser', '/api/browser/targets', '/api/browser/stream']
const BROWSER_WRITE_PATHS = ['/api/robot-browser', '/api/robot-browser/sites', '/api/browser/targets', '/api/browser/targets/activate', '/api/browser/link',
  '/api/browser/link/attach', '/api/browser/claim', '/api/browser/input', '/api/browser/end']
const WRITE_PATHS = ['/api/wecom/attach', '/api/wecom/attach/cancel', '/api/wecom/attach/retry',
  // The first-use card's source, close and clear: one local file, no journal, no network.
  '/api/first-use',
  '/api/feishu/attach', '/api/feishu/attach/cancel', '/api/feishu/attach/retry',
  '/api/slack/attach', '/api/slack/attach/cancel', '/api/slack/attach/retry', '/api/slack/verify', '/api/login', '/api/logout', '/api/logout/all',
  '/api/ui/network', '/api/ui/public-url', '/api/ui/update-settings', '/api/feishu/admins',
  '/api/groups', '/api/groups/provider', '/api/groups/brain', '/api/fs/mkdir',
  '/api/groups/order', '/api/groups/policy', '/api/groups/redact',
  // Which user-level MCP servers a Claude conversation leaves out: an ordinary
  // group edit, taken while the group is settled, read at the next turn.
  '/api/groups/plugins',
  // The language of the bot's own words in one conversation: read again for
  // the next message, so it does not wait for a running task.
  '/api/groups/lang',
  '/api/groups/codex-steer', '/api/groups/steer', '/api/groups/pause', '/api/groups/stop',
  // Create a Feishu group: one platform call that writes no config and touches
  // no journal; binding the new group is the ordinary /api/groups write.
  '/api/feishu/chats/create',
  // A fresh session only for an idle, settled group (same rule as /new).
  '/api/groups/new', '/api/groups/interrupt',
  // The service-wide proxy: saved for the next start, this process keeps
  // running as it is (src/c2configcontrol.js). A restart asked here waits for
  // idle and is offered only where launchd starts the service again.
  '/api/proxy', '/api/service/restart',
  '/api/agent', '/api/provider-settings', '/api/codex/verify', '/api/usage/refresh',
  // The overview's model usage card, every model card asked again; writes nothing.
  '/api/usage/view/refresh',
  // The model library goes through the same validated writer: an edit that
  // changes what a group runs waits for that group and starts a new session.
  '/api/providers/add', '/api/provider-key', '/api/providers/hidden', '/api/providers/order',
  '/api/default-provider', '/api/claude/verify',
  // Account sign-in from the model library (src/runnerlogin.js): runs the executor's login; writes no SintBot config.
  '/api/runner-login', '/api/runner-login/code', '/api/runner-login/cancel',
  // Probe a backend's model list again now; writes no config and no journal.
  '/api/models/refresh',
  // The live model list of an endpoint and key typed into the model card dialog (not saved; writes nothing).
  '/api/providers/models',
  // Upgrade the machine's Codex program: one fixed install command, refused
  // while a group runs a Codex turn (serverbase).
  '/api/codex/cli/upgrade',
  // Upgrade the machine's Claude Code program the way it was installed: fixed
  // commands, refused while a group runs a Claude Code turn (serverbase).
  '/api/claude/cli/upgrade',
  // One headless trial reply outside every journal and session (like a
  // one-off agent run); it does not take a group concurrency slot.
  '/api/test',
  // The same trial for an endpoint and key typed into the model dialog (Verify key); writes no config.
  '/api/providers/test',
  '/api/inbox/dismiss', '/api/issues/status',
  // Console injection through the ordinary busy-followup ingress, the line shown in
  // the group and the reply delivered there. The posted line is the platform
  // message that drives the turn (see consolesay.createDurableConsoleSay).
  '/api/groups/say',
  // A line typed into a local conversation enters the same service ingress as
  // a group message and takes the same durable receipt.
  '/api/local/send',
  // A file for the next message (its bytes are the body), and taking away a conversation's files.
  '/api/upload', '/api/uploads/clear',
  // A file under a turn shown in its folder, for a page on this machine only (serverbase checks).
  '/api/media/reveal',
  // Seal a held group: only offered where launchd starts the service again
  // after the stop (see src/c2consoleseal.js).
  '/api/groups/seal',
  // Scheduled tasks: kept under the data directory, outside the configuration
  // and every journal; an edit is read by the next minute tick and does not
  // wait for the conversation.
  '/api/schedules/add', '/api/schedules/update', '/api/schedules/toggle', '/api/schedules/remove',
  // Software updates: check and ignore anywhere; install only when launchd
  // manages this exact entry (the updater refuses every other run mode).
  '/api/update/check', '/api/update/start', '/api/update/ignore']
// Removing a group project (the configuration writer closes it and archives
// its journal) and disbanding a Feishu group, which ends in the same removal.
// Removing a model card goes through the same validated writer as hiding one:
// built-in cards, the default, cards a group runs or will switch to stay.
const DELETE_PATHS = ['/api/groups', '/api/feishu/chats', '/api/providers']
const SUPPORTED_RUNNERS = ['claude', 'codex']
const { groupBrain } = require('./core/brain')
const { pendingBrainOf, pendingBrainRev } = require('./groupbrain')
const { codexCatalogWindows, windowForProvider } = require('./agent/modelwindows')
const { GROUP_COMMANDS } = require('./runtimefacts')
const { contextView, conversationStep, agentsView } = require('./agent/privatecore')
const progress = require('./core/turnprogress')
const { turnLine } = require('./ui/conversations')

// What the context bar says about compaction for one conversation: the two
// lines, a running compaction and the last outcome, as the core reads the
// engine's facts and the window the bar is drawn against. Nothing to say
// (not opened, an error) is null: the bar stays as it is.
function compactionView(engine, chatId, window) {
  try {
    const facts = engine?.compactionFacts?.(chatId, window)
    return facts ? contextView(facts) : null
  } catch { return null }
}

// What a group runs on one backend, for console rows: configured values only;
// what the executor finally selected is reported by the run itself.
function brainFields(group, name, provider, cfg) {
  const b = groupBrain(group, name, provider, { defaultProvider: cfg.defaultProvider })
  return { model: b.model, reasoningEffort: b.effort, speed: b.speed || '', groupModel: b.groupModel, groupEffort: b.groupEffort,
    source: b.groupModel ? 'group' : b.defaultModel ? 'provider' : 'default', actualModel: null }
}

function createC2ConsoleFacade({ getBindings, getCapacity, getConfig, getHeld = () => new Map(), activity = null, store = null,
  // The conversation record (src/ui/conversations.js); null where this run keeps none.
  conversations = null,
  // The files given with messages from the console (src/ui/uploads.js); null where this run keeps none.
  uploads = null,
  // The other images the page shows (src/ui/media.js), and the folder a conversation's platform saves files it receives in; null where this run keeps none.
  media = null, inboxOf = () => null,
  assertWriterLock, validateConfig, applyConfig, beforeWrite = () => true,
  appliedResets = () => [], now = Date.now,
  // Whether a group's task settings would wait, and the change held for its
  // next task (src/c2configcontrol.js); absent in a run without them.
  groupSettled = null, setPendingBrain = null,
  // Console injection reaches a group only through the service's own ingress
  // and that group's real platform adapter. Without them it is refused.
  getPlatform = null, routeMessage = null, isServing = () => false, isFrozen = () => false,
  acquireCapacity = null,
  // The local conversation adapter of the live transport (null until it starts).
  getLocal = () => null, localConfirmMs = 5_000, localPollMs = 10,
  // Console seal of a held group (null where this run cannot restart itself)
  // and the last one that did not complete.
  sealHeld = null, lastSealFailure = () => null,
  // Restart from the console (null where this run does not come back by
  // itself), whether one asked now would wait, and the proxy saved when this
  // service started.
  restartService = null, restartBusy = () => false, startedProxy = '', claudeHome = '',
  // Conversations that reached the service without being connected
  // (src/c2multigroupservice.js unconfiguredChats), most recent first.
  getUnconfigured = () => [],
  // The robot browser (src/botbrowser.js), or null where this run has none.
  robotBrowser = null,
  log = () => {} } = {}) {
  for (const callback of [getBindings, getCapacity, getConfig, getHeld, assertWriterLock,
    validateConfig, applyConfig, beforeWrite, appliedResets, now, isServing, isFrozen, getUnconfigured, log]) {
    if (typeof callback !== 'function') throw new TypeError('C2 console needs live authority and configuration hooks')
  }
  if ((getPlatform === null) !== (routeMessage === null) ||
      getPlatform !== null && (typeof getPlatform !== 'function' || typeof routeMessage !== 'function')) {
    throw new TypeError('C2 console injection needs both the group platform and the service ingress')
  }
  if ([validateConfig, applyConfig, beforeWrite].some(callback => callback.constructor?.name === 'AsyncFunction')) {
    throw new TypeError('C2 console configuration hooks must be synchronous')
  }
  const startedAt = now()
  const trials = require('./consoletrials').createConsoleTrials({ getCapacity, acquireCapacity,
    assertWriterLock, isServing, isFrozen })
  const capabilities = Object.freeze({ mode: 'durable-v2',
    // Conversations held in the console itself; the page shows them when set.
    localChat: typeof getLocal === 'function',
    sealHeld: typeof sealHeld === 'function',
    restart: typeof restartService === 'function',
    // Files may go with a message from the console (src/ui/uploads.js), at most so many of so large.
    files: uploads ? { bytes: uploads.limits.bytes, count: uploads.limits.files } : null,
    groupCommands: GROUP_COMMANDS,
    reason: '此操作尚未接入当前版本的持久处理流程，未执行。',
    summary: '实时状态、认证管理、停止任务、空闲群开新会话、支持忙时跟进的控制台插话、绑定新群、群的模型切换（Codex / Claude Code；任务进行中改的下个任务起生效）、空闲群的项目目录修改、模型的添加与设置，以及后台运行时的软件升级已接入；项目目录等其余设置在该群有任务或未结记录时不能修改，这时也不能开新会话；改模型的型号、后端或端点时，用它的群须空闲，并会开始新的一段对话。插话会把这句话（标着「管理员」）和回复都发进群，群忙时按该群的忙时跟进设置尝试加入当前任务，关闭或暂不支持时排队；确认模型读取后才显示已加入；静默插话和不回复的插话暂不支持。定时任务已接入：到点在会话里发一行并按普通消息处理、只发一句话，或在项目目录运行一条命令；同一次至多触发一次，错过的不补。可以移除群项目、解散飞书群：群里须没有任务在进行，暂停或出故障的群也能移除，它的记录归档保留、不会重发。移除模型和画布暂不可用。',
    allowed: { GET: robotBrowser ? [...READ_PATHS, ...BROWSER_READ_PATHS] : READ_PATHS,
      POST: robotBrowser ? [...WRITE_PATHS, ...BROWSER_WRITE_PATHS] : WRITE_PATHS, DELETE: DELETE_PATHS } })
  function held() {
    if (assertWriterLock() !== true) throw new Error('服务写入权限已失效，操作未执行')
  }
  const chatFacts = createC2ChatFacts({ getBindings, getConfig, getHeld, assertWriterLock, isServing, isFrozen })
  const { bindings, groupBusy, receiptState } = chatFacts
  function clearSession(chatId) {
    held()
    const binding = bindings().get(chatId)
    if (!binding) throw new Error('此群未运行，未开新对话')
    if (binding.runtime?.closed === true) throw new Error('此群当前未开放，未开新对话')
    const busy = '该群有任务进行中或记录未结账，先停止或等它结束再开新对话'
    if (groupBusy(chatId, binding)) throw new Error(busy)
    // The configuration writer's settled check as well: an effect not yet
    // acknowledged or a notice of unknown outcome also keeps the session.
    try { assertJournalScope(binding.journal, chatId, { requireSettled: true }) } catch (error) {
      throw new Error(busy, { cause: error })
    }
    if (binding.engine.stopIdleCompact?.(chatId, '会话已重置')) {
      throw new Error('正在停止会话整理，稍后再开新对话')
    }
    binding.engine.store.resetSessionAndStats(chatId)
    return true
  }
  // Console injection: an open group, idle or running. Checked
  // before the line is posted, so a refused group shows nothing, and again
  // right after; the service ingress remains the final authority.
  function sayGate(chatId) {
    const facts = chatFacts.read(chatId)
    if (!facts.open) return 'not-serving'
    if (facts.paused) return 'paused'
    if (facts.held) return 'held'
    if (facts.upgrading) return 'upgrading'
    if (!facts.bound) return 'not-serving'
    if (facts.stopping) return 'busy'
    if (facts.queued >= (facts.admissionPending ? 3 : 2)) return 'queue-full'
    return null
  }
  function locateSay(chatId, receiptId) {
    const binding = bindings().get(chatId)
    const rt = binding?.engine?.rts?.get(chatId)
    const state = receiptState(chatId, receiptId)
    if (state === 'completed') return { state: 'done' }
    const steer = rt?.v2SteerEntries?.get(receiptId)
    if (steer) return { state: steer.accepted && steer.landed ? 'joined' : 'following' }
    const queue = (binding?.journal?.consoleSnapshot?.() || binding?.journal?.snapshot())?.state?.lanes?.queue?.[chatId]?.queue || []
    const index = queue.findIndex(item => item.id === `receipt:job:${receiptId}`)
    if (index >= 0) return { state: 'queued', ahead: index, join: false }
    if (rt?.v2RunningJobs?.some(job => job.msg?._c2ReceiptId === receiptId)) return { state: 'started' }
    return { state: 'accepted' }
  }
  const say = getPlatform ? createDurableConsoleSay({ getPlatform,
    getGroup: chatId => getConfig().groups?.[chatId] || null,
    gate: sayGate, route: routeMessage, receiptState, locate: locateSay, log, now }) : null
  // A line typed into a local conversation. The adapter stores it, then hands
  // it to the service ingress; this waits only until the message is registered
  // (a receipt exists) or refused, never for the turn itself. Pause, hold,
  // recovery and upgrade are decided by the ingress and answered in the
  // conversation like in a group.
  const REFUSALS = { 'group-held': 'held', 'group-recovering': 'recovering', upgrading: 'upgrading', 'no-model': 'no-model' }
  async function localSend(chatId, text, { requestId } = {}) {
    const group = isLocalChatId(chatId) ? getConfig().groups?.[chatId] : null
    if (!group || group.platform !== 'local') return { ok: false, reason: 'unbound' }
    if (group.paused) return { ok: false, reason: 'paused' }
    let locked = false
    try { locked = assertWriterLock() === true } catch {}
    const local = getLocal()
    if (!locked || isServing() !== true || !local) return { ok: false, reason: 'not-serving' }
    let sent
    try { sent = local.submit(chatId, String(text ?? ''), { requestId }) } catch (error) {
      if (error instanceof LocalChatError) return { ok: false, reason: error.reason }
      log('local send: ' + (error?.message || String(error)))
      return { ok: false, reason: 'store-failed' }
    }
    const receiptId = taskId({ source: 'message', chatId, sourceId: sent.id })
    const settled = sent.settled.then(value => ({ value }), error => ({ error }))
    let stopped = false
    settled.then(() => { stopped = true })
    const registered = (async () => {
      const deadline = Date.now() + localConfirmMs
      while (!stopped && Date.now() < deadline) {
        if (receiptState(chatId, receiptId)) return { admitted: true }
        await new Promise(resolve => setTimeout(resolve, localPollMs))
      }
      return receiptState(chatId, receiptId) ? { admitted: true } : { timeout: true }
    })()
    const first = await Promise.race([settled, registered])
    if (first.admitted) return { ok: true, id: sent.id, where: locateSay(chatId, receiptId) }
    if (first.timeout) return { ok: true, id: sent.id, where: { state: 'unconfirmed' } }
    const { value, error } = first
    const state = receiptState(chatId, receiptId)
    if (state) return { ok: true, id: sent.id, where: state === 'completed' ? { state: 'done' } : locateSay(chatId, receiptId) }
    if (error) return { ok: false, id: sent.id, reason: 'inject-failed' }
    if (value?.duplicate) return { ok: true, id: sent.id, where: { state: 'duplicate' } }
    // A command or a refusal: the ingress has already answered in the conversation.
    if (value?.rejected) {
      return { ok: true, id: sent.id, where: { state: String(text).trim().startsWith('/') && !REFUSALS[value.reason]
        ? 'command' : 'refused', reason: REFUSALS[value.reason] || value.reason, notified: value.notified === true } }
    }
    if (value?.held) return { ok: true, id: sent.id, where: { state: 'refused', reason: 'held' } }
    if (value?.recovered) return { ok: true, id: sent.id, where: { state: 'refused', reason: 'recovering' } }
    if (value?.ignored || value?.quarantined) return { ok: false, id: sent.id, reason: 'not-serving' }
    return { ok: true, id: sent.id, where: { state: 'done' } }
  }
  function localHistory(chatId, options = {}) {
    const group = isLocalChatId(chatId) ? getConfig().groups?.[chatId] : null
    if (!group || group.platform !== 'local') return null
    const local = getLocal()
    return local ? local.history(chatId, options) : []
  }
  function getLiveState() {
    const cfg = getConfig()
    const capacity = getCapacity()
    const heldGroups = getHeld()
    let sealFailure = null
    try { sealFailure = heldGroups.size ? lastSealFailure() : null } catch {}
    const groups = {}
    let queue = 0
    for (const [chatId, group] of Object.entries(cfg.groups || {})) {
      const binding = bindings().get(chatId)
      const hold = heldGroups.get(chatId)
      const rt = binding?.engine?.rts.get(chatId)
      const snapshot = binding?.journal?.consoleSnapshot?.() || binding?.journal?.snapshot()
      const pending = snapshot?.receipts?.pending || []
      const queued = snapshot?.state?.lanes?.queue?.[chatId]?.queue?.length || 0
      queue += queued
      const context = activity?.context(chatId, (binding?.engine?.store || store)?.getSession(chatId),
        !!rt?.v2NormalRouteActive, rt?.v2RunnerGeneration) || null
      groups[chatId] = {
        context,
        busy: !!rt?.v2NormalRouteActive,
        finalizing: !!rt?.v2TerminalStarted,
        followups: !!rt?.v2SteerControl && !rt?.v2SteerClosing && !rt?.v2TerminalStarted,
        queue: queued, pending: pending.length,
        queueFaulted: !group.paused && (!binding || (!rt?.v2NormalRouteActive && !!binding.gate?.blocked)),
        waitingForCapacity: !!rt?.v2AdmissionPending,
        // Compaction on the context bar: the engine's facts, the core's view.
        compaction: compactionView(binding?.engine, chatId, context?.windowTokens),
        sinceMs: rt?.v2StartedAt ? Math.max(0, now() - rt.v2StartedAt) : 0,
        sessionId: (binding?.engine?.store || store)?.getSession(chatId) || '',
        // Why a console injection would be refused right now (null = accepted).
        sayBlocked: say ? sayGate(chatId) : 'not-serving',
        // A held group needs the operator: its last result is unknown.
        ...(hold ? { held: true, heldReason: hold.reason, heldSinceMs: Math.max(0, now() - hold.since),
          ...(sealFailure?.chatId === chatId ? { sealError: sealFailure.error } : {}) } : {}),
      }
    }
    const activeBindingsReady = Object.entries(cfg.groups || {})
      .filter(([chatId, group]) => !group.paused && !heldGroups.has(chatId))
      .every(([chatId]) => bindings().has(chatId))
    return { running: assertWriterLock() === true && !capacity.closed && activeBindingsReady,
      uptimeMs: Math.max(0, now() - startedAt),
      concurrency: { active: capacity.active, max: capacity.maxConcurrent },
      queue, waiting: capacity.waiting, held: heldGroups.size, groups }
  }
  // The receipts a conversation's journal holds unsettled that the activity
  // record has no row for: registered and waiting, or started.
  function pendingReceipts(chatId, binding, snap = binding.journal.consoleSnapshot?.() || binding.journal.snapshot()) {
    const rt = binding.engine.rts.get(chatId)
    return snap.receipts.pending.filter(receipt => !activity?.has(chatId, receipt.id)).map(receipt => ({ id: receipt.id,
      ts: receipt.acceptedAt, running: !!rt?.v2RunningJobs?.some(job => job.msg?._c2ReceiptId === receipt.id) }))
  }
  function getActivity() {
    const cfg = getConfig(), items = []
    for (const [chatId, binding] of bindings()) {
      const snap = binding.journal.consoleSnapshot?.() || binding.journal.snapshot()
      const group = cfg.groups[chatId]?.name || chatId.slice(-8)
      for (const { id, ts, running } of pendingReceipts(chatId, binding, snap)) {
        // A row drawn from the receipt alone has no message text: the service's
        // own words take its place, in both interface languages (the panel is
        // outside the page's translation, and one update reaches every page).
        items.push({ id, chatId, group, ts,
          kind: running ? 'start' : 'done', status: running ? 'running' : '等待处理',
          text: running ? '正在处理群消息' : '消息已登记，等待处理',
          textEn: running ? 'Processing a group message' : 'Message recorded, waiting to be processed', sender: '' })
      }
      for (const receipt of snap.receipts.completed.slice(-30)) {
        if (activity?.has(chatId, receipt.id)) continue
        // A settled receipt alone does not prove successful answer delivery.
        items.push({ id: receipt.id, chatId, group, ts: receipt.settledAt,
          kind: 'done', status: '已结账', text: '消息处理记录已结账', textEn: 'Message record settled', sender: '' })
      }
    }
    const recent = activity?.list({ limit: 100 }).activity || []
    return [...recent, ...items].filter(item => cfg.groups[item.chatId])
      .sort((a, b) => Number(a.kind !== 'start') - Number(b.kind !== 'start') || b.ts - a.ts).slice(0, 100)
  }
  function activityPage(query = {}) {
    const cfg = getConfig(), live = getLiveState()
    const meta = activity?.list({ limit: 1 }) || { epoch: 'receipts', revision: 0 }
    const groups = Object.entries(cfg.groups || {}).map(([chatId, group]) => {
      const binding = bindings().get(chatId), groupStore = binding?.engine?.store || store
      const providerName = groupStore?.getProvider?.(chatId) || group.provider || cfg.defaultProvider
      const provider = cfg.providers?.[providerName] || {}
      const stats = groupStore?.getSessionStats?.(chatId), session = groupStore?.getSession?.(chatId)
      const context = live.groups[chatId].context || (session && stats?.sessionId === session && Number.isFinite(stats.ctx)
        ? { usedTokens: stats.ctx, windowTokens: null, measuredAt: null, quality: 'historical' } : null)
      return { chatId, name: group.name || chatId.slice(-8), project: path.basename(group.workdir || '') || '—',
        workdir: group.workdir || '', runner: provider.runner || 'claude', provider: providerName || '',
        ...brainFields(group, providerName, provider, cfg),
        paused: !!group.paused, ...live.groups[chatId], context }
    })
    const rows = getActivity().filter(row => (!query.chatId || row.chatId === query.chatId) && (!query.status || row.status === query.status))
    const offset = Math.max(0, Math.min(100, Number(query.offset) || 0)), limit = Math.max(1, Math.min(100, Number(query.limit) || 30))
    return { epoch: meta.epoch, revision: meta.revision, storageError: !!meta.storageError, groups,
      total: rows.length, activity: rows.slice(offset, offset + limit) }
  }
  // One page of a conversation's record, drawn by the core from the lines'
  // metadata. The newest page also carries the conversation's turns still
  // open: each activity row not yet closed, then each receipt the activity
  // record has no row for (no body), after the record's lines in the order
  // they were accepted. Null for a conversation not configured.
  const servesChat = chatId => typeof chatId === 'string' && !!chatId && Object.hasOwn(getConfig().groups || {}, chatId)
  // The files a message is about to carry, as the model is told them (the
  // core lists them after the words, in the conversation's language), and as
  // the platform is given them. A reason instead when they cannot go.
  function attach(chatId, text, ids, lang) {
    if (!uploads || !servesChat(chatId)) return { reason: 'files' }
    let files
    try { files = uploads.pick(chatId, ids) } catch (error) { return { reason: error?.reason || 'files' } }
    const dir = uploads.folder(chatId)
    if (!dir) return { reason: 'files-gone' }
    // A list the built-in core will not word (a name it does not take) is refused as files, not as a fault.
    let made
    try {
      made = conversationStep({ op: 'attach', lang: lang === 'en' ? 'en' : 'zh', text: String(text ?? ''), dir,
        files: files.map(file => ({ name: file.name, stored: path.basename(file.path), image: file.shown, size: file.size })) })
    } catch { return { reason: 'files' } }
    return { text: made.text, files: files.map(file => ({ path: file.path, name: file.name, image: file.shown, size: file.size })) }
  }
  // A line written in the console that quotes words of the conversation, as
  // it is sent: the core puts the quoted words first (in the conversation's
  // language). Null when the quote cannot be written that way.
  function quote(text, q, lang) {
    if (!q || typeof q !== 'object') return null
    try {
      return conversationStep({ op: 'quote', lang: lang === 'en' ? 'en' : 'zh', text: String(text ?? ''),
        quote: { who: String(q.who ?? ''), when: String(q.when ?? ''), said: String(q.said ?? ''), whole: q.whole === true } }).text
    } catch { return null }
  }
  // A message's quote, apart from its words (the core finds the block).
  function splitQuote(text) {
    if (typeof text !== 'string' || !text.startsWith('> ')) return { text, quote: null }
    try { return conversationStep({ op: 'quoted', text }) } catch { return { text, quote: null } }
  }
  // A message's words and the files its list names, for the page.
  function splitFiles(chatId, dir, text) {
    if (!dir || typeof text !== 'string' || !text.includes(dir)) return { text, files: null }
    try {
      const found = conversationStep({ op: 'attached', text, dir })
      return found.ids.length ? { text: found.text, files: uploads.describe(chatId, found.ids) } : { text, files: null }
    } catch { return { text, files: null } }
  }
  // A message's words and the images its markers name (the core reads the
  // markers), each as the reference the page asks /api/media for.
  const gallery = items => ({ items, ...conversationStep({ op: 'gallery', n: items.length }) })
  function splitMedia(text, inbox) {
    if (!media || typeof text !== 'string' || !text.includes('[图片 ')) return { text, media: null }
    try {
      const found = conversationStep({ op: 'media', text, inbox })
      if (!found.refs.length) return { text, media: null }
      return { text: found.text, media: gallery(found.refs.map(r => ({ ref: r.kind === 'feishu' ? `f:${r.message}:${r.key}` : `i:${r.name}` }))) }
    } catch { return { text, media: null } }
  }
  // What a message shows: its words, files that are not images, and its images (the console's own among them).
  function shown(chatId, filesDir, inbox, raw) {
    const { text: words, files } = splitFiles(chatId, filesDir, raw)
    const { text: said, quote: quoted } = splitQuote(words)
    const { text, media: images } = splitMedia(said, inbox)
    const own = (files || []).filter(f => f.shown && !f.gone), rest = (files || []).filter(f => !(f.shown && !f.gone))
    let pics = images
    if (own.length) { try { pics = gallery([...own.map(f => ({ ref: 'u:' + f.id, name: f.name })), ...(images?.items || [])]) } catch { pics = images } }
    return { text, ...(quoted ? { quote: quoted } : {}), ...(rest.length ? { files: rest } : own.length && !pics ? { files } : {}), ...(pics ? { media: pics } : {}) }
  }
  // Files under a turn: each one's type and size from the host, how it is shown from the core
  // (with `named`, also which of the files an answer names are listed).
  const { typeOf: fileType, headOf, sniff } = require('./ui/media')
  // Asked in batches of 100, the most the core takes at once (a named list is one batch: at most 32 names).
  function fileItems(list, named = false) {
    const out = []
    for (let at = 0; at < list.length; at += 100) {
      const part = list.slice(at, at + 100)
      try {
        const { items } = conversationStep({ op: 'files', items: part.map(f => ({ type: f.type, size: f.size })), ...(named ? { named: true } : {}) })
        part.forEach((f, i) => out.push({ ref: f.ref, name: f.name, size: f.size, type: f.type, show: items[i].show, open: items[i].open,
          ...(named ? { listed: items[i].listed } : {}) }))
      } catch { /* this batch is not shown */ }
    }
    return out
  }
  // The system's own spelling of a path (on macOS its case too), so one file is one path.
  const realDir = dir => { try { return fs.realpathSync.native(dir) } catch { return null } }
  // A file of the project folder `root` (its real path) as the core reads one an answer names, links
  // followed: a plain file whose real path is one too (no link out of the folder or to a hidden file).
  function projectFile(workdir, root, rel) {
    if (!root) return null
    try {
      const file = fs.realpathSync.native(path.join(workdir, ...rel.split('/')))
      if (!file.startsWith(root + path.sep)) return null
      const real = path.relative(root, file).split(path.sep).join('/')
      if (real !== rel && conversationStep({ op: 'paths', text: '`' + real + '`', dir: workdir }).paths[0] !== real) return null
      const stat = fs.statSync(file)
      return stat.isFile() ? { path: file, size: stat.size } : null
    } catch { return null }
  }
  // What a file is by its name, except a picture's name on bytes that are none.
  function projectType(file, rel) {
    const type = fileType(rel)
    return type.startsWith('image/') && !sniff(headOf(file)) ? 'application/octet-stream' : type
  }
  // Where in the project a sent file was: as it was named and as it really is (a folder in it may be a link); none for
  // one from elsewhere.
  function pathsInProject(file, workdir, root) {
    let real = file; try { real = fs.realpathSync.native(file) } catch {}
    const out = new Set()
    for (const [dir, at] of [[workdir, file], [root, file], [root, real]]) {
      const rel = typeof dir === 'string' && dir ? path.relative(dir, at) : ''
      if (rel && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..') out.add(rel.split(path.sep).join('/'))
    }
    return [...out]
  }
  // A path the page gives back is taken only as the core reads one in an answer.
  function namedFile(chatId, rel) {
    const workdir = getConfig().groups?.[chatId]?.workdir
    if (typeof workdir !== 'string' || typeof rel !== 'string' || !rel) return null
    try { if (conversationStep({ op: 'paths', text: '`' + rel + '`', dir: workdir }).paths[0] !== rel) return null } catch { return null }
    return projectFile(workdir, realDir(workdir), rel)
  }
  // The project files an answer names that are there and the core lists, but none the turn sent already.
  // A closed turn's list is kept a minute: a page is read again every second or so while a task runs.
  const namedCache = new Map()
  // The project files a page was given for each conversation: the only ones it may fetch or show in their folder.
  const namedShown = new Map() // chatId -> Set of paths
  function noteShown(chatId, files) {
    let set = namedShown.get(chatId)
    if (!set) { set = new Set(); namedShown.set(chatId, set) }
    for (const f of files) { set.delete(f.ref); set.add(f.ref) }
    for (const k of set) { if (set.size <= 2000) break; set.delete(k) }
  }
  function namedFiles(chatId, turnId, workdir, root, reply, sentFrom) {
    if (typeof workdir !== 'string' || !workdir || !root || typeof reply !== 'string' || !reply) return []
    const key = chatId + '\n' + turnId + '\n' + workdir + '\n' + reply.length + '\n' + [...sentFrom].join('\n')
    const hit = namedCache.get(key)
    if (hit && now() - hit.at < 60e3) { noteShown(chatId, hit.files); return hit.files }
    let rels = []
    try { rels = conversationStep({ op: 'paths', text: reply, dir: workdir }).paths } catch { rels = [] }
    const found = [], seen = new Set(sentFrom)
    for (const rel of rels) {
      const file = projectFile(workdir, root, rel)
      // One file named twice (another case, a link in the project to it) is listed once.
      if (file && !seen.has(file.path)) seen.add(file.path), found.push({ ref: 'p:' + rel, name: path.basename(rel), type: projectType(file.path, rel), size: file.size })
    }
    const files = found.length ? fileItems(found, true).filter(f => f.listed).map(({ listed, ...f }) => f) : []
    namedCache.delete(key); namedCache.set(key, { at: now(), files }); noteShown(chatId, files)
    for (const k of namedCache.keys()) { if (namedCache.size <= 500) break; namedCache.delete(k) }
    return files
  }
  // The words of an answer without the step lines its fold lists (`listed`);
  // a step line the fold does not hold (past its limit) stays, marked as a step.
  function answerWords(reply, listed) {
    const text = String(reply || '')
    if (!progress.milestonesOf(text).length) return text
    const shown = new Set(Array.isArray(listed) ? listed : []), lines = []
    progress.scanMilestoneLines(text, (line, step) => { if (step == null) lines.push(line); else if (!shown.has(step)) lines.push('▶ ' + step) })
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  }
  // The tools a turn used, counted by kind in words (each with the tools'
  // own names, for the page's tooltip): the same table as the card's steps.
  function toolWords(tools) {
    const out = new Map()
    for (const t of Array.isArray(tools) ? tools : []) {
      if (!t || typeof t.name !== 'string') continue
      const n = Number.isSafeInteger(t.count) && t.count > 0 ? t.count : 1
      const zh = progress.toolWord(t.name, 'zh'), en = progress.toolWord(t.name, 'en'), key = zh || '\u0000other'
      const w = out.get(key) || { zh: zh || '其他工具', en: en || 'other tools', n: 0, names: [] }
      w.n += n; w.names.push(t.name + (n > 1 ? '×' + n : '')); out.set(key, w)
    }
    return [...out.values()].sort((a, b) => b.n - a.n)
  }
  // How a thinking depth is written (XHigh, Med): the core's label.
  const depthLabels = new Map()
  function effortLabel(effort) {
    const raw = String(effort || '')
    if (!raw) return ''
    if (!depthLabels.has(raw)) {
      let label = raw
      try { label = agentsView({ state: null, now: 0, main: { model: '', effort: raw, speed: '' } }).rows[0].effort || raw } catch {}
      depthLabels.set(raw, label)
    }
    return depthLabels.get(raw)
  }
  // After how long without a sign of life a running turn says it has been quiet (as the card's pulse).
  const quietAfterMs = cfg => { const v = Number(cfg?.agent?.cardPulseStaleMs); return Number.isFinite(v) && v > 0 ? v : 2 * 60 * 1000 }
  function conversationPage(chatId, { before = null, limit } = {}) {
    const cfg = getConfig()
    if (typeof chatId !== 'string' || !chatId || !Object.hasOwn(cfg.groups || {}, chatId) || !conversations) return null
    const filesDir = uploads?.folder(chatId) || null
    const page = conversations.page(chatId, { before, limit })
    const byTime = (a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0)
    const open = []
    if (before === null || before === undefined || before === '') {
      const seen = new Set(page.lines.filter(line => line.t === 'turn').map(line => line.id))
      for (const row of activity?.list({ chatId, limit: 100 }).activity || []) {
        if (row.kind !== 'start' || seen.has(row.id)) continue
        const full = activity.detail(chatId, row.id)
        if (!full) continue
        seen.add(row.id)
        open.push({ line: { ...turnLine(full), doing: Array.isArray(full.doing) ? full.doing : [], doingEn: Array.isArray(full.doingEn) ? full.doingEn : [],
          agents: full.agents && Array.isArray(full.agents.rows) ? full.agents : null, aliveAt: Number.isFinite(full.aliveAt) ? full.aliveAt : null,
          reply: activity.liveText?.(chatId, row.id) || '' }, open: true, bare: false })
      }
      const binding = bindings().get(chatId)
      for (const receipt of binding ? pendingReceipts(chatId, binding) : []) {
        if (seen.has(receipt.id)) continue
        seen.add(receipt.id)
        open.push({ line: turnLine({ id: receipt.id, ts: receipt.ts, status: receipt.running ? 'running' : '等待处理' }), open: true, bare: true })
      }
    }
    // A task's question and the notices under it are written before the task's
    // own line, which is added when it closes. A page that would begin between
    // them begins earlier instead, at the first line one of its tasks names,
    // so the question is not shown on two pages nor a notice left on its own.
    let stored = page.lines, cursor = page.before
    for (let round = 0; round < 3 && cursor !== null; round++) {
      const named = new Set()
      for (const line of [...stored, ...open.map(item => item.line)]) {
        if (line.t !== 'turn') continue
        for (const m of line.messages) if (m && typeof m.sourceMessageId === 'string' && m.sourceMessageId) named.add(m.sourceMessageId)
      }
      if (!named.size) break
      const behind = conversations.page(chatId, { before: cursor, limit: 60 })
      const at = behind.lines.findIndex(line => line.t === 'in' ? named.has(line.id)
        : line.t === 'out' && (named.has(line.id) || typeof line.replyTo === 'string' && named.has(line.replyTo)))
      if (at < 0) break
      stored = behind.lines.slice(at).concat(stored)
      cursor = at === 0 ? behind.before : String(behind.offsets[at])
    }
    const lines = stored.map(line => ({ line, open: false, bare: false })).sort((a, b) => byTime(a.line, b.line))
    lines.push(...open.sort((a, b) => byTime(a.line, b.line)))
    const count = list => Array.isArray(list) ? list.reduce((sum, item) => sum + (Number.isSafeInteger(item?.count) && item.count > 0 ? item.count : 1), 0) : 0
    const asked = line => line.messages.filter(m => m && typeof m === 'object')
    const time = value => Number.isFinite(value) && value >= 0 ? value : null
    const meta = ({ line, open, bare }) => line.t === 'turn'
      ? { t: 'turn', id: line.id, status: String(line.status ?? ''), open, bare, from: time(line.startedAt), to: open ? null : time(line.endedAt),
        messageIds: asked(line).map(m => m.sourceMessageId).filter(id => typeof id === 'string' && id),
        // A closed answer that held nothing but step lines has none to show.
        reply: !!(open ? line.reply : answerWords(line.reply, line.milestones)), err: !!line.err, tools: count(line.tools), milestones: Array.isArray(line.milestones) ? line.milestones.length : 0,
        subs: Math.max(Number.isSafeInteger(line.subs?.n) && line.subs.n > 0 ? line.subs.n : 0, Array.isArray(line.subagents) ? line.subagents.length : 0),
        tokens: !!line.tokens,
        // How many lines of its running state it has: what it is doing now, who is working.
        live: open && !bare ? (Array.isArray(line.doing) && line.doing.length ? 1 : 0) + (line.agents?.rows?.length || 0) : 0 }
      : line.t === 'in' ? { t: 'in', id: line.id, slash: line.text.trimStart().startsWith('/') }
        : { t: 'out', id: line.id, tone: line.tone, replyTo: typeof line.replyTo === 'string' && line.replyTo ? line.replyTo : null }
    const metas = lines.map(meta)
    // The images the service sent while the page's turns ran.
    const starts = metas.filter(m => m.t === 'turn' && m.from !== null).map(m => m.from)
    let sent = []
    try { sent = media && starts.length ? media.sent(chatId, Math.min(...starts), now()) : [] } catch { sent = [] }
    const { blocks } = conversationStep({ op: 'page', lines: metas, sent: sent.map(e => e.ts) })
    const workdir = cfg.groups?.[chatId]?.workdir, root = typeof workdir === 'string' ? realDir(workdir) : null
    const inbox = media ? inboxOf(chatId) || null : null
    const groupStore = bindings().get(chatId)?.engine?.store || store
    let stats = null
    try { stats = groupStore?.getSessionStats?.(chatId) || null } catch { stats = null }
    const number = value => Number.isFinite(value) && value >= 0 ? value : 0
    return { chatId, storageError: conversations.status().storageError === true, before: cursor,
      session: stats && typeof stats === 'object' ? { turns: number(stats.turns), in: number(stats.in), out: number(stats.out) } : null,
      blocks: blocks.map(block => {
        const { line, open, bare } = lines[block.line]
        if (block.show !== 'turn') {
          return { id: line.id, type: line.t, ts: line.ts, tone: block.tone, sender: line.sender || '', ...shown(chatId, filesDir, inbox, line.text) }
        }
        // What it sent: images in the gallery, other files as the core shows them; then the project files its answer names.
        const went = block.sent.map(i => sent[i])
        // Each send its own reference (the same bytes may have gone from two places, with two names).
        const sentFiles = fileItems(went.filter(e => e.kind === 'file').map(e => ({ ref: 's:' + e.id + ':' + e.ts, name: e.name, type: e.type, size: e.size })))
        const sentFrom = new Set(went.filter(e => e.from).map(e => { try { return fs.realpathSync.native(e.from) } catch { return e.from } }))
        // Where in the project each sent file was, for a link to it by its path in the answer; one from elsewhere has none.
        const sentAt = {}
        for (const e of went) {
          const at = e.from ? pathsInProject(e.from, workdir, root) : [], ref = e.kind === 'file' ? 's:' + e.id + ':' + e.ts : 's:' + e.id
          if (at.length) sentAt[ref] = [...new Set([...(sentAt[ref] || []), ...at])]
        }
        const named = open ? [] : namedFiles(chatId, line.id, workdir, root, line.reply, sentFrom)
        const tiles = [...went.filter(e => e.kind !== 'file').map(e => ({ ref: 's:' + e.id, name: e.name })),
          ...sentFiles.filter(f => f.show === 'image').map(f => ({ ref: f.ref, name: f.name }))]
        let pics = null
        if (tiles.length) { try { pics = gallery(tiles) } catch { pics = null } }
        const namedTiles = named.filter(f => f.show === 'image').map(f => ({ ref: f.ref, name: f.name }))
        let namedPics = null
        if (namedTiles.length) { try { namedPics = gallery(namedTiles) } catch { namedPics = null } }
        const sentRest = sentFiles.filter(f => f.show !== 'image'), namedRest = named.filter(f => f.show !== 'image')
        return { id: line.id, type: 'turn', ts: line.ts, open, bare, tone: block.tone, tag: block.tag, parts: block.parts,
          asks: asked(line).map(m => ({ id: m.sourceMessageId || m.id, sender: m.sender, state: m.state, ...shown(chatId, filesDir, inbox, m.text) })),
          ...(pics ? { sent: pics } : {}),
          ...(sentRest.length ? { sentFiles: sentRest } : {}),
          ...(Object.keys(sentAt).length ? { sentAt } : {}),
          ...(namedPics || namedRest.length ? { named: { ...(namedPics ? { media: namedPics } : {}), files: namedRest } } : {}),
          notes: block.notes.map(at => ({ id: lines[at].line.id, ts: lines[at].line.ts, text: lines[at].line.text })),
          // An answer's `>> ` lines are its steps, listed in the fold: not again in its words (records before 1.6.6 kept them there).
          reply: open ? line.reply : answerWords(line.reply, line.milestones), err: line.err, tools: line.tools, toolWords: toolWords(line.tools), milestones: line.milestones,
          doing: Array.isArray(line.doing) ? line.doing : [], doingEn: Array.isArray(line.doingEn) ? line.doingEn : [], tokens: line.tokens, subs: line.subs,
          ...(open ? { agents: line.agents || null, aliveAt: line.aliveAt ?? null, quietAfterMs: quietAfterMs(cfg) }
            : { subagents: Array.isArray(line.subagents) ? line.subagents : [] }),
          startedAt: line.startedAt, endedAt: line.endedAt, ms: line.ms, model: line.model, runner: line.runner,
          effort: line.effort, effortLabel: effortLabel(line.effort), truncated: line.truncated }
      }) }
  }
  return {
    capabilities,
    beginTrial: controller => trials.begin(controller),
    allows: (method, pathname) => (capabilities.allowed[method] || []).includes(pathname),
    // A provider without a runner field is Claude Code, as everywhere else.
    providerSupported: provider => SUPPORTED_RUNNERS.includes(provider?.runner || 'claude'),
    getLiveState, getActivity, activityPage,
    activityDetail(chatId, id) { return getConfig().groups?.[chatId] ? activity?.detail(chatId, id) || null : null },
    conversationPage,
    serves: servesChat,
    // An image the page names (src/ui/media.js): null when this run keeps none.
    // `p:<path>`: a file of the project an answer names, read in place (no bigger than the page may fetch).
    media: media ? {
      open: async (chatId, ref, opts) => {
        if (!servesChat(chatId)) return null
        if (typeof ref === 'string' && ref.startsWith('p:')) {
          if (!namedShown.get(chatId)?.has(ref)) return null
          const rel = ref.slice(2), file = namedFile(chatId, rel)
          if (!file) return null
          const type = projectType(file.path, rel)
          // A project file may change under the same path: never kept by the browser.
          return fileItems([{ ref, name: path.basename(rel), type, size: file.size }])[0]?.open ? { path: file.path, type, size: file.size, fresh: true } : null
        }
        return media.open(chatId, ref, opts)
      },
      // Where a file under a turn is on this machine, to show it in its folder: a sent one where it was sent from while it is there.
      locate: async (chatId, ref) => {
        if (!servesChat(chatId) || typeof ref !== 'string') return null
        if (ref.startsWith('p:')) return namedShown.get(chatId)?.has(ref) ? namedFile(chatId, ref.slice(2))?.path || null : null
        const kept = await media.open(chatId, ref)
        if (!kept) return null
        try { if (kept.from && fs.lstatSync(kept.from).isFile()) return kept.from } catch {}
        return kept.path
      },
    } : null,
    // Files given with messages (src/ui/uploads.js): null when this run keeps none.
    files: uploads ? {
      limits: uploads.limits,
      receive: (chatId, stream, meta) => servesChat(chatId) ? uploads.receive(chatId, stream, meta) : Promise.reject(Object.assign(new Error('unbound'), { reason: 'unbound' })),
      get: (chatId, id) => servesChat(chatId) ? uploads.get(chatId, id) : null,
      // The images kept for the page (src/ui/media.js) count and go with them.
      usage: chatId => {
        if (!servesChat(chatId)) return null
        const own = uploads.usage(chatId), more = media ? media.usage(chatId) : { count: 0, bytes: 0 }
        return { count: own.count + more.count, bytes: own.bytes + more.bytes }
      },
      clear: chatId => { if (!servesChat(chatId)) return null; held(); return uploads.clear(chatId) + (media ? media.clear(chatId) : 0) },
      attach, sent: (chatId, ids) => uploads.sent(chatId, ids), went: (chatId, ids) => uploads.went(chatId, ids), unsent: (chatId, ids) => uploads.unsent(chatId, ids),
    } : null,
    // A console line that quotes words of the conversation, as it is sent (null: it cannot be).
    quote,
    // What the proxy notice needs from this run: the proxy saved at start,
    // whether launchd brings the service back, whether a restart would wait.
    proxyFacts: () => ({ started: String(startedProxy || ''), managed: typeof restartService === 'function',
      busy: typeof restartService === 'function' ? restartBusy() === true : false }),
    // Whose Claude Code settings say what a card without an endpoint reaches:
    // the account's home when the service names it, none otherwise.
    claudeHome: () => String(claudeHome || ''),
    validateConfig(raw) { held(); validateConfig(raw) },
    beforeWrite(raw) { held(); beforeWrite(raw) },
    applyConfig(raw) { held(); applyConfig(raw) },
    // Groups whose session the last applied configuration write reset.
    appliedResets: () => appliedResets(),
    groupSettled: typeof groupSettled === 'function' ? chatId => { held(); return groupSettled(chatId) } : null,
    setPendingBrain: typeof setPendingBrain === 'function' ? (chatId, pending) => { held(); return setPendingBrain(chatId, pending) } : null,
    decorateState(state) {
      state.runtimeCapabilities = capabilities
      state.hostPlatform = process.platform // a fact: the page words "this Mac" for the system it is on
      for (const group of state.groups || []) {
        const cfg = getConfig(), source = cfg.groups?.[group.chatId] || {}
        const provider = cfg.providers?.[group.effectiveProvider || source.provider || cfg.defaultProvider]
        const name = group.effectiveProvider || source.provider || cfg.defaultProvider
        const fields = brainFields(source, name, provider, cfg)
        Object.assign(group, { configuredModel: fields.model, modelSource: fields.source,
          actualModel: null, brain: { provider: name, model: fields.model, effort: fields.reasoningEffort, speed: fields.speed,
            groupModel: fields.groupModel, groupEffort: fields.groupEffort },
          providerPrefs: source.providerPrefs || null,
          // The setting held for this group's next task (the page shows it beside the model).
          pendingBrain: (() => {
            const p = pendingBrainOf(source.pendingBrain)
            if (!p) return null
            const pick = { ...(p.model ? { model: p.model } : {}), ...(p.effort ? { effort: p.effort } : {}), ...(p.speed ? { speed: p.speed } : {}) }
            const b = groupBrain({ provider: p.provider, providerPrefs: { [p.provider]: pick } }, p.provider, cfg.providers?.[p.provider], { defaultProvider: cfg.defaultProvider })
            // at: which held change this is, so the page's 「取消」 drops only the one it showed.
            return { provider: p.provider, model: b.model || '', effort: b.effort || '', speed: b.speed || '', ...(p.at ? { at: p.at } : {}), rev: pendingBrainRev(p) }
          })(),
          contextWindow: provider ? windowForProvider({ ...provider, model: fields.model }, null, codexCatalogWindows()) : null })
      }
      state.previews = (state.previews || []).filter(item => getConfig().groups?.[item.chatId])
      state.leftovers = { supported: false, rows: [], error: null }
      // Someone wrote to the bot in a conversation not connected to a project
      // (a Slack channel where it was @-mentioned, say): the page offers to add it.
      let unconfigured = []
      try { const list = getUnconfigured(); if (Array.isArray(list)) unconfigured = list } catch {}
      const bound = getConfig().groups || {}
      state.unconfiguredChats = unconfigured.filter(item => item && typeof item.chatId === 'string' && !bound[item.chatId])
        .slice(0, 10).map(item => ({ chatId: item.chatId, platform: item.platform || null, sender: item.sender || '',
          lastAt: item.lastAt, count: item.count }))
    },
    control: {
      providerOf(chatId) {
        const binding = bindings().get(chatId)
        const cfg = getConfig(), group = cfg.groups?.[chatId]
        return binding?.engine?.store?.getProvider(chatId) || group?.provider || cfg.defaultProvider
      },
      stop(chatId) {
        held()
        const binding = bindings().get(chatId)
        if (!binding) throw new Error('此群未运行，未执行停止')
        return binding.engine.stop(chatId)
      },
      clearSession,
      // Same signature as the legacy daemon's say; the result says honestly
      // whether the line drove a turn ({ ok, where }) or why it did not.
      say(chatId, text, shown, quiet, options) {
        return say ? say(chatId, text, shown, quiet, options)
          : Promise.resolve({ ok: false, reason: 'no-daemon' })
      },
      // A durable stop settles later, so a busy group is never reset here:
      // the operator stops it first and starts the new session once idle.
      interrupt(chatId) {
        clearSession(chatId)
        return { wasBusy: false }
      },
      localSend, localHistory,
      sealHeld(chatId) {
        held()
        if (typeof sealHeld !== 'function') throw new Error('只有后台托管运行时才能在这里封存；请停止服务后按使用指南在终端处理')
        return sealHeld(chatId)
      },
      restartService() {
        held()
        if (typeof restartService !== 'function') throw new Error('只有后台托管运行时才能在这里重启；请在启动它的终端里停止后重新启动')
        return restartService()
      },
    },
  }
}

function createC2Console(options = {}) {
  const { stateDir, configPath, getConnHealth, host = '127.0.0.1', log = () => {} } = options
  if (!path.isAbsolute(stateDir || '') || !path.isAbsolute(configPath || '')) {
    throw new TypeError('C2 console requires explicit installation paths')
  }
  const facade = createC2ConsoleFacade(options)
  // The process-wide model list (also used by /model), when the service has one.
  facade.modelCatalog = typeof options.modelCatalog === 'function' ? options.modelCatalog : null
  const ui = createUiServer({
    getWecomChats: options.getWecomChats, wecomAttach: options.wecomAttach, feishuAttach: options.feishuAttach || null,
    getSlackChats: options.getSlackChats, slackAttach: options.slackAttach, configPath, host, log, getConnHealth, updater: options.updater || null,
    // The service's scheduled tasks (null where this run has none: every
    // /api/schedules request is then refused).
    schedules: options.schedules || null,
    onHostChange: options.onHostChange, codexCli: options.codexCli || null, claudeCli: options.claudeCli || null,
    getLiveState: facade.getLiveState, control: facade.control, runtimePolicy: facade,
    // The robot browser (src/botbrowser.js) and the takeover card's states, when this run has them.
    robotBrowser: options.robotBrowser || null, robotSites: options.robotSites || null,
    onTakeoverClaim: options.onTakeoverClaim || null, onTakeoverExpire: options.onTakeoverExpire || null,
    onTakeoverEnd: options.onTakeoverEnd || null,
    firstUse: options.firstUse || null,
    // The bot's name and picture are kept in the data directory (src/botidentity.js).
    identityDir: stateDir,
    // What this Mac's settings read as, and whether a saved proxy answers (injected by tests).
    systemFacts: options.systemFacts || null, probeProxy: options.probeProxy || null,
    // What this machine has left, as read (injected by tests).
    machineFacts: options.machineFacts || null,
    issuesPath: path.join(stateDir, 'issues.jsonl'),
    sessionsPath: path.join(stateDir, 'ui-sessions.json'),
    auditPath: path.join(stateDir, 'audit.jsonl'),
    ledgerPath: path.join(stateDir, 'turns.jsonl'),
    inboxDismissPath: path.join(stateDir, 'inbox-dismissed.json'),
    verifyFile: path.join(stateDir, 'verify.json'),
  })
  let previous = null
  const unsubscribe = options.activity?.subscribe(() => {
    const page = facade.activityPage({ limit: 100 })
    const before = new Map((previous?.activity || []).map(row => [row.chatId + ':' + row.id, JSON.stringify(row)]))
    const current = new Set(page.activity.map(row => row.chatId + ':' + row.id))
    const changed = page.activity.filter(row => before.get(row.chatId + ':' + row.id) !== JSON.stringify(row))
    const groups = page.groups.filter(group => JSON.stringify(previous?.groups.find(g => g.chatId === group.chatId)) !== JSON.stringify(group))
    ui.pushEvent('activity-update', { epoch: page.epoch, revision: page.revision, storageError: page.storageError,
      activity: changed, groups, removed: [...before.keys()].filter(id => !current.has(id)) })
    previous = page
  })
  // What a running task is saying, as it is written (only of a project this console serves).
  const unsubscribeLive = options.activity?.subscribeLive?.(frame => { if (facade.serves(frame.chatId)) ui.pushEvent('conversation-live', frame) })
  return { ...ui, facade, close() { unsubscribe?.(); unsubscribeLive?.(); ui.close() } }
}

module.exports = { createC2Console, createC2ConsoleFacade }
