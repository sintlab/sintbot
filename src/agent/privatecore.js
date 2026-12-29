// ABI v55 adapter for the built-in decision core. Manifest assembly still stays in JS.
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')

const EXPECTED_SHA256 = '399689d7c5514a5b3fd4d97f764825cd16ef5df4890f2dd43f699153687b1530'
let bytes
try {
  bytes = fs.readFileSync(path.join(__dirname, 'privatecore.wasm'))
} catch (cause) {
  throw new Error('SintBot binary core is missing or unreadable; reinstall the matching package', { cause })
}
if (createHash('sha256').update(bytes).digest('hex') !== EXPECTED_SHA256) {
  throw new Error('SintBot binary core does not match its loader; reinstall the matching package')
}
let core
let compiled
function boot() {
  compiled = compiled || new WebAssembly.Module(bytes)
  core = new WebAssembly.Instance(compiled).exports
}
let engineStepPoisoned = false
function resetBinaryCore() { boot(); engineStepPoisoned = false }
try {
  boot()
} catch (cause) {
  throw new Error('SintBot binary core cannot start on this runtime', { cause })
}
if (core.abi_version() !== 70) throw new Error('SintBot binary core ABI mismatch')
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

function callText(name, text, ...args) {
  const input = encoder.encode(String(text || ''))
  const ptr = core.alloc(input.length)
  try {
    new Uint8Array(core.memory.buffer).set(input, ptr)
    return core[name](ptr, input.length, ...args)
  } finally {
    new Uint8Array(core.memory.buffer).fill(0, ptr, ptr + input.length)
    core.dealloc(ptr, input.length)
    input.fill(0)
  }
}

const HUMAN = {
  overload: '模型这会儿排不上队(服务端过载)',
  ratelimit: '请求太密,被暂时限流了',
  gateway: '模型服务暂时不可用',
  network: '暂时连不上模型服务(网络故障)',
}

function classifyError(text) {
  const code = callText('classify_error', text)
  if (code >= 1 && code <= 4) return {
    quota: { kind: code === 4 ? 'account' : 'quota', window: code === 1 ? 'weekly' : code === 2 ? 'session' : null },
  }
  if (code === 9) return { sessionMissing: true }
  const kind = { 5: 'overload', 6: 'ratelimit', 7: 'gateway', 8: 'network' }[code]
  if (kind) return { transient: { kind, human: HUMAN[kind] } }
  if (code !== 0) throw new Error(`SintBot binary core returned unknown result ${code}`)
  return null
}

function routeBackend(runner, codexApp, codexSteer, codexProjectDocFallback) {
  const flags = (codexApp ? 1 : 0) | (codexSteer ? 2 : 0) | (codexProjectDocFallback ? 4 : 0)
  const code = callText('route_backend', runner, flags)
  const route = { 0: 'claude', 1: 'codex-exec', 2: 'codex-app' }[code]
  if (!route) throw new Error(`SintBot binary core returned unknown backend ${code}`)
  return route
}

function sandboxTier(permissionMode) {
  const code = callText('sandbox_tier', permissionMode)
  if (code === 0) return 'read-only'
  if (code === 1) return 'danger-full-access'
  throw new Error(`SintBot binary core returned unknown sandbox tier ${code}`)
}

function appErrorOverride(status, hasKind, hasQuota, sessionMissing, hasTransient) {
  const code = core.app_error_override(Number(status), Number(!!hasKind), Number(!!hasQuota), Number(!!sessionMissing), Number(!!hasTransient))
  if (code === 0) return null
  if (code === 1) return 'account'
  if (code === 2) return 'network'
  if (code === 3) return 'gateway'
  throw new Error(`SintBot binary core returned unknown App error decision ${code}`)
}

// `reteach` (ABI 42): this resumed turn carries the conversation rules again
// (the core's brief_step asked for it); the two facts travel as flag bits.
function codexBuildPrompt(prompt, appendSystemPrompt, isResume, reteach = false) {
  const promptBytes = encoder.encode(prompt)
  const appendixBytes = encoder.encode(appendSystemPrompt || '')
  const promptPtr = core.alloc(promptBytes.length)
  let appendixPtr = 0, outputPtr = 0, outputSize = 0
  try {
    appendixPtr = core.alloc(appendixBytes.length)
    new Uint8Array(core.memory.buffer).set(promptBytes, promptPtr)
    new Uint8Array(core.memory.buffer).set(appendixBytes, appendixPtr)
    outputPtr = core.codex_build_prompt(promptPtr, promptBytes.length, appendixPtr, appendixBytes.length, (isResume ? 1 : 0) | (reteach === true ? 2 : 0))
    if (!outputPtr) throw new Error('SintBot binary core could not build Codex prompt')
    const buffer = core.memory.buffer
    if (outputPtr + 4 > buffer.byteLength) throw new Error('SintBot binary core returned an invalid Codex prompt')
    const length = new DataView(buffer).getUint32(outputPtr, true)
    outputSize = length + 4
    if (outputPtr + outputSize > buffer.byteLength) throw new Error('SintBot binary core returned an invalid Codex prompt')
    return decoder.decode(new Uint8Array(buffer, outputPtr + 4, length))
  } finally {
    const memory = new Uint8Array(core.memory.buffer)
    if (outputPtr && outputSize && outputPtr + outputSize <= memory.length) memory.fill(0, outputPtr, outputPtr + outputSize)
    if (outputPtr && outputSize) core.dealloc(outputPtr, outputSize)
    memory.fill(0, promptPtr, promptPtr + promptBytes.length)
    core.dealloc(promptPtr, promptBytes.length)
    if (appendixPtr) {
      memory.fill(0, appendixPtr, appendixPtr + appendixBytes.length)
      core.dealloc(appendixPtr, appendixBytes.length)
    }
    promptBytes.fill(0)
    appendixBytes.fill(0)
  }
}

function codexBuildArgs(options) {
  const input = encoder.encode(JSON.stringify(options))
  const inputPtr = core.alloc(input.length)
  let outputPtr = 0, outputSize = 0
  try {
    new Uint8Array(core.memory.buffer).set(input, inputPtr)
    outputPtr = core.codex_build_args(inputPtr, input.length)
    if (!outputPtr) throw new Error('SintBot binary core could not build Codex arguments')
    const buffer = core.memory.buffer
    if (outputPtr + 4 > buffer.byteLength) throw new Error('SintBot binary core returned invalid Codex arguments')
    const length = new DataView(buffer).getUint32(outputPtr, true)
    outputSize = length + 4
    if (outputPtr + outputSize > buffer.byteLength) throw new Error('SintBot binary core returned invalid Codex arguments')
    const args = JSON.parse(decoder.decode(new Uint8Array(buffer, outputPtr + 4, length)))
    if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) {
      throw new Error('SintBot binary core returned invalid Codex arguments')
    }
    return args
  } finally {
    const memory = new Uint8Array(core.memory.buffer)
    if (outputPtr && outputSize && outputPtr + outputSize <= memory.length) memory.fill(0, outputPtr, outputPtr + outputSize)
    if (outputPtr && outputSize) core.dealloc(outputPtr, outputSize)
    memory.fill(0, inputPtr, inputPtr + input.length)
    core.dealloc(inputPtr, input.length)
    input.fill(0)
  }
}

function appUsageFromTotal(total) {
  const input = encoder.encode(JSON.stringify(total ?? null))
  const inputPtr = core.alloc(input.length)
  let outputPtr = 0, outputSize = 0
  try {
    new Uint8Array(core.memory.buffer).set(input, inputPtr)
    outputPtr = core.app_usage_from_total(inputPtr, input.length)
    if (!outputPtr) throw new Error('SintBot binary core could not map App usage')
    const buffer = core.memory.buffer
    if (outputPtr + 4 > buffer.byteLength) throw new Error('SintBot binary core returned invalid App usage')
    const length = new DataView(buffer).getUint32(outputPtr, true)
    outputSize = length + 4
    if (outputPtr + outputSize > buffer.byteLength) throw new Error('SintBot binary core returned invalid App usage')
    const usage = JSON.parse(decoder.decode(new Uint8Array(buffer, outputPtr + 4, length)))
    if (usage !== null && (typeof usage !== 'object' || Array.isArray(usage))) {
      throw new Error('SintBot binary core returned invalid App usage')
    }
    return usage
  } finally {
    const memory = new Uint8Array(core.memory.buffer)
    if (outputPtr && outputSize && outputPtr + outputSize <= memory.length) memory.fill(0, outputPtr, outputPtr + outputSize)
    if (outputPtr && outputSize) core.dealloc(outputPtr, outputSize)
    memory.fill(0, inputPtr, inputPtr + input.length)
    core.dealloc(inputPtr, input.length)
    input.fill(0)
  }
}

// ABI 54: the subagent facts of a Claude Code result, numbers only. The
// usage since each result of the turn keeps four token counts per model,
// never the model's name or cost; the executor's own count keeps its numbers.
const finiteOrUndefined = value => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
// A set with an entry that is not usage (a model's entry null, say) is not
// usage either: left out, the total would be short and look whole.
function modelUsageFacts(modelUsage) {
  if (!modelUsage || typeof modelUsage !== 'object' || Array.isArray(modelUsage)) return undefined
  const entries = Object.values(modelUsage)
  if (!entries.every(entry => entry && typeof entry === 'object' && !Array.isArray(entry))) return undefined
  return entries.map(entry => ({
    inputTokens: finiteOrUndefined(entry.inputTokens),
    outputTokens: finiteOrUndefined(entry.outputTokens),
    cacheReadInputTokens: finiteOrUndefined(entry.cacheReadInputTokens),
    cacheCreationInputTokens: finiteOrUndefined(entry.cacheCreationInputTokens),
  }))
}
// One set that is not usage makes the turn's total unknown rather than short.
function modelUsageSinceFacts(sets) {
  if (!Array.isArray(sets)) return undefined
  const facts = sets.map(modelUsageFacts)
  return facts.every(Boolean) ? facts : undefined
}
function subagentStatsFacts(stats) {
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return undefined
  const killed = stats.killed && typeof stats.killed === 'object'
    ? Object.values(stats.killed).map(finiteOrUndefined).filter(value => value !== undefined)
    : finiteOrUndefined(stats.killed)
  return { spawned: finiteOrUndefined(stats.spawned), max_depth: finiteOrUndefined(stats.max_depth),
    failed: finiteOrUndefined(stats.failed), killed }
}

function settleUsage(prior, sessionKey, result, agentsSeen) {
  // Only numeric/accounting fields cross this ABI. A run result may also hold
  // model text or tool output, which the usage decision must never receive.
  const usage = result && result.usage
  const projection = {
    usage: usage ? {
      input_tokens: usage.input_tokens,
      cached_input_tokens: usage.cached_input_tokens,
      output_tokens: usage.output_tokens,
      cache_read_input_tokens: usage.cache_read_input_tokens,
      cache_creation_input_tokens: usage.cache_creation_input_tokens,
    } : null,
    usageCumulative: result && result.usageCumulative,
    contextTokens: result && result.contextTokens,
    contextCompacted: result && result.contextCompacted,
    modelUsageSince: modelUsageSinceFacts(result && result.modelUsageSince),
    subagentStats: subagentStatsFacts(result && result.subagentStats),
  }
  const input = encoder.encode(JSON.stringify({ prior, sessionKey, result: projection,
    agentsSeen: finiteOrUndefined(agentsSeen) }))
  const inputPtr = core.alloc(input.length)
  let outputPtr = 0, outputSize = 0
  try {
    new Uint8Array(core.memory.buffer).set(input, inputPtr)
    outputPtr = core.settle_usage(inputPtr, input.length)
    if (!outputPtr) throw new Error('SintBot binary core could not settle usage')
    const buffer = core.memory.buffer
    if (outputPtr + 4 > buffer.byteLength) throw new Error('SintBot binary core returned invalid usage decision')
    const length = new DataView(buffer).getUint32(outputPtr, true)
    outputSize = length + 4
    if (outputPtr + outputSize > buffer.byteLength) throw new Error('SintBot binary core returned invalid usage decision')
    const decision = JSON.parse(decoder.decode(new Uint8Array(buffer, outputPtr + 4, length)))
    if (!decision || typeof decision !== 'object' || typeof decision.write !== 'boolean' ||
        (decision.tokens !== null && (typeof decision.tokens !== 'object' || Array.isArray(decision.tokens))) ||
        (decision.write && (!decision.stats || typeof decision.stats !== 'object' || Array.isArray(decision.stats))) ||
        (decision.subs !== undefined && (!decision.subs || typeof decision.subs !== 'object' ||
          Array.isArray(decision.subs) || !(decision.subs.n > 0)))) {
      throw new Error('SintBot binary core returned invalid usage decision')
    }
    return decision
  } finally {
    const memory = new Uint8Array(core.memory.buffer)
    if (outputPtr && outputSize && outputPtr + outputSize <= memory.length) memory.fill(0, outputPtr, outputPtr + outputSize)
    if (outputPtr && outputSize) core.dealloc(outputPtr, outputSize)
    memory.fill(0, inputPtr, inputPtr + input.length)
    core.dealloc(inputPtr, input.length)
    input.fill(0)
  }
}

function appBuildRequest(options) {
  const input = encoder.encode(JSON.stringify(options))
  const inputPtr = core.alloc(input.length)
  let outputPtr = 0, outputSize = 0
  try {
    new Uint8Array(core.memory.buffer).set(input, inputPtr)
    outputPtr = core.app_build_request(inputPtr, input.length)
    if (!outputPtr) throw new Error('SintBot binary core could not build App request')
    const buffer = core.memory.buffer
    if (outputPtr + 4 > buffer.byteLength) throw new Error('SintBot binary core returned invalid App request')
    const length = new DataView(buffer).getUint32(outputPtr, true)
    outputSize = length + 4
    if (outputPtr + outputSize > buffer.byteLength) throw new Error('SintBot binary core returned invalid App request')
    const request = JSON.parse(decoder.decode(new Uint8Array(buffer, outputPtr + 4, length)))
    if (!request || !['thread/start', 'thread/resume', 'turn/start'].includes(request.method) ||
        !request.params || typeof request.params !== 'object' || Array.isArray(request.params)) {
      throw new Error('SintBot binary core returned invalid App request')
    }
    return request
  } finally {
    const memory = new Uint8Array(core.memory.buffer)
    if (outputPtr && outputSize && outputPtr + outputSize <= memory.length) memory.fill(0, outputPtr, outputPtr + outputSize)
    if (outputPtr && outputSize) core.dealloc(outputPtr, outputSize)
    memory.fill(0, inputPtr, inputPtr + input.length)
    core.dealloc(inputPtr, input.length)
    input.fill(0)
  }
}

function claudeBaseSkillAllows() {
  const outputPtr = core.claude_base_skills()
  if (!outputPtr) throw new Error('SintBot binary core could not provide Claude base skills')
  let outputSize = 0
  try {
    const buffer = core.memory.buffer
    if (outputPtr + 4 > buffer.byteLength) throw new Error('SintBot binary core returned invalid Claude base skills')
    const length = new DataView(buffer).getUint32(outputPtr, true)
    outputSize = length + 4
    if (outputPtr + outputSize > buffer.byteLength) throw new Error('SintBot binary core returned invalid Claude base skills')
    const skills = JSON.parse(decoder.decode(new Uint8Array(buffer, outputPtr + 4, length)))
    if (!Array.isArray(skills) || !skills.every((s) => typeof s === 'string')) throw new Error('SintBot binary core returned invalid Claude base skills')
    return skills
  } finally {
    const memory = new Uint8Array(core.memory.buffer)
    if (outputSize && outputPtr + outputSize <= memory.length) memory.fill(0, outputPtr, outputPtr + outputSize)
    if (outputSize) core.dealloc(outputPtr, outputSize)
  }
}

function claudeBuildArgs(options) {
  const input = encoder.encode(JSON.stringify(options))
  const inputPtr = core.alloc(input.length)
  let outputPtr = 0, outputSize = 0
  try {
    new Uint8Array(core.memory.buffer).set(input, inputPtr)
    outputPtr = core.claude_build_args(inputPtr, input.length)
    if (!outputPtr) throw new Error('SintBot binary core could not build Claude arguments')
    const buffer = core.memory.buffer
    if (outputPtr + 4 > buffer.byteLength) throw new Error('SintBot binary core returned invalid Claude arguments')
    const length = new DataView(buffer).getUint32(outputPtr, true)
    outputSize = length + 4
    if (outputPtr + outputSize > buffer.byteLength) throw new Error('SintBot binary core returned invalid Claude arguments')
    const args = JSON.parse(decoder.decode(new Uint8Array(buffer, outputPtr + 4, length)))
    if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) throw new Error('SintBot binary core returned invalid Claude arguments')
    return args
  } finally {
    const memory = new Uint8Array(core.memory.buffer)
    if (outputPtr && outputSize && outputPtr + outputSize <= memory.length) memory.fill(0, outputPtr, outputPtr + outputSize)
    if (outputPtr && outputSize) core.dealloc(outputPtr, outputSize)
    memory.fill(0, inputPtr, inputPtr + input.length)
    core.dealloc(inputPtr, input.length)
    input.fill(0)
  }
}

// Event data from an executor goes to the core as JSON. A value nested deeper
// than the JavaScript stack allows (sooner on Windows than on macOS) fails the
// same clean way as one the core itself refuses, not with a stack overflow.
function encodeEventJson(value, context) {
  try { return encoder.encode(JSON.stringify(value)) } catch (error) {
    if (error instanceof RangeError) throw new Error(`SintBot binary core could not ${context}`)
    throw error
  }
}

function claudeNormalizeEvent(event) {
  const errorJson = event && event.is_error && Array.isArray(event.errors)
    ? event.errors.map((item) => JSON.stringify(item) ?? null) : null
  const input = encodeEventJson({ event, errorJson }, 'normalize Claude event')
  const inputPtr = core.alloc(input.length)
  let outputPtr = 0, outputSize = 0
  try {
    new Uint8Array(core.memory.buffer).set(input, inputPtr)
    outputPtr = core.claude_normalize_event(inputPtr, input.length)
    if (!outputPtr) throw new Error('SintBot binary core could not normalize Claude event')
    const buffer = core.memory.buffer
    if (outputPtr + 4 > buffer.byteLength) throw new Error('SintBot binary core returned invalid Claude event')
    const length = new DataView(buffer).getUint32(outputPtr, true)
    outputSize = length + 4
    if (outputPtr + outputSize > buffer.byteLength) throw new Error('SintBot binary core returned invalid Claude event')
    const normalized = JSON.parse(decoder.decode(new Uint8Array(buffer, outputPtr + 4, length)))
    if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized)) {
      throw new Error('SintBot binary core returned invalid Claude event')
    }
    return normalized
  } finally {
    const memory = new Uint8Array(core.memory.buffer)
    if (outputPtr && outputSize && outputPtr + outputSize <= memory.length) memory.fill(0, outputPtr, outputPtr + outputSize)
    if (outputPtr && outputSize) core.dealloc(outputPtr, outputSize)
    memory.fill(0, inputPtr, inputPtr + input.length)
    core.dealloc(inputPtr, input.length)
    input.fill(0)
  }
}

function coreJson(name, inputValue, context) {
  const input = encodeEventJson(inputValue, context)
  const inputPtr = core.alloc(input.length)
  let outputPtr = 0, outputSize = 0
  try {
    new Uint8Array(core.memory.buffer).set(input, inputPtr)
    outputPtr = core[name](inputPtr, input.length)
    if (!outputPtr) throw new Error(`SintBot binary core could not ${context}`)
    const buffer = core.memory.buffer
    if (outputPtr + 4 > buffer.byteLength) throw new Error(`SintBot binary core returned invalid ${context}`)
    const length = new DataView(buffer).getUint32(outputPtr, true)
    outputSize = length + 4
    if (outputPtr + outputSize > buffer.byteLength) throw new Error(`SintBot binary core returned invalid ${context}`)
    return JSON.parse(decoder.decode(new Uint8Array(buffer, outputPtr + 4, length)))
  } finally {
    const memory = new Uint8Array(core.memory.buffer)
    if (outputPtr && outputSize && outputPtr + outputSize <= memory.length) memory.fill(0, outputPtr, outputPtr + outputSize)
    if (outputPtr && outputSize) core.dealloc(outputPtr, outputSize)
    memory.fill(0, inputPtr, inputPtr + input.length)
    core.dealloc(inputPtr, input.length)
    input.fill(0)
  }
}

function claudePluginAllowRules(mcpNames, skillNames) {
  if (!Array.isArray(mcpNames) || !Array.isArray(skillNames) ||
      [...mcpNames, ...skillNames].some((name) => typeof name !== 'string')) {
    throw new TypeError('invalid Claude plugin names')
  }
  const value = coreJson('claude_plugin_allow_rules', { mcpNames, skillNames }, 'decide Claude plugin permissions')
  if (!Array.isArray(value) || value.some((rule) => typeof rule !== 'string')) {
    throw new Error('SintBot binary core returned invalid Claude plugin permissions')
  }
  return value
}

function codexNormalizeEvent(event) {
  const value = coreJson('codex_normalize_event', event, 'normalize Codex event')
  if (value !== null && (typeof value !== 'object' || Array.isArray(value))) throw new Error('SintBot binary core returned invalid Codex event')
  return value
}

function codexParseError(raw) {
  const value = coreJson('codex_parse_error', String(raw || ''), 'parse Codex error')
  if (!value || typeof value.text !== 'string' || typeof value.param !== 'string') throw new Error('SintBot binary core returned invalid Codex error')
  return value
}

function appNormalizeItem(method, item) {
  const value = coreJson('app_normalize_item', { method, item }, 'normalize App item')
  if (value !== null && (typeof value !== 'object' || Array.isArray(value))) throw new Error('SintBot binary core returned invalid App item')
  return value
}

function appStreamTail(finalText, streamed) {
  const value = coreJson('app_stream_tail', { finalText, streamed }, 'reconcile App message deltas')
  if (value !== null && typeof value !== 'string') throw new Error('SintBot binary core returned invalid App message tail')
  return value
}

function appNoticeAction(method, { threadMatches, turnMatches, activeTurn, completed, codexApp, hasTurnId, hasItemId }) {
  const flags = (threadMatches ? 1 : 0) | (turnMatches ? 2 : 0) | (activeTurn ? 4 : 0) |
    (completed ? 8 : 0) | (codexApp ? 16 : 0) | (hasTurnId ? 32 : 0) | (hasItemId ? 64 : 0)
  const code = callText('app_notice_action', method, flags)
  if (code >= 0 && code <= 5) return code
  throw new Error(`SintBot binary core returned unknown App notification action ${code}`)
}

function appDeltaNext(previous, delta) {
  const previousBytes = new Uint8Array(previous.length * 2)
  const deltaBytes = new Uint8Array(delta.length * 2)
  for (let i = 0; i < previous.length; i++) {
    const unit = previous.charCodeAt(i)
    previousBytes[i * 2] = unit & 255
    previousBytes[i * 2 + 1] = unit >>> 8
  }
  for (let i = 0; i < delta.length; i++) {
    const unit = delta.charCodeAt(i)
    deltaBytes[i * 2] = unit & 255
    deltaBytes[i * 2 + 1] = unit >>> 8
  }
  const previousPtr = core.alloc(previousBytes.length)
  let deltaPtr = 0, outputPtr = 0, outputSize = 0
  try {
    deltaPtr = core.alloc(deltaBytes.length)
    new Uint8Array(core.memory.buffer).set(previousBytes, previousPtr)
    new Uint8Array(core.memory.buffer).set(deltaBytes, deltaPtr)
    outputPtr = core.app_delta_next(previousPtr, previousBytes.length, deltaPtr, deltaBytes.length)
    if (!outputPtr) {
      if (!delta.length) return null
      throw new Error('SintBot binary core could not accumulate App message delta')
    }
    const buffer = core.memory.buffer
    if (outputPtr + 4 > buffer.byteLength) throw new Error('SintBot binary core returned invalid App delta')
    const length = new DataView(buffer).getUint32(outputPtr, true)
    outputSize = length + 4
    if (length !== previousBytes.length + deltaBytes.length || outputPtr + outputSize > buffer.byteLength) {
      throw new Error('SintBot binary core returned invalid App delta')
    }
    const bytes = new Uint8Array(buffer, outputPtr + 4, length)
    const units = new Uint16Array(length / 2)
    for (let i = 0; i < units.length; i++) units[i] = bytes[i * 2] | (bytes[i * 2 + 1] << 8)
    let result = ''
    for (let i = 0; i < units.length; i += 8192) result += String.fromCharCode(...units.subarray(i, i + 8192))
    return result
  } finally {
    const memory = new Uint8Array(core.memory.buffer)
    if (outputPtr && outputSize && outputPtr + outputSize <= memory.length) memory.fill(0, outputPtr, outputPtr + outputSize)
    if (outputPtr && outputSize) core.dealloc(outputPtr, outputSize)
    memory.fill(0, previousPtr, previousPtr + previousBytes.length)
    core.dealloc(previousPtr, previousBytes.length)
    if (deltaPtr) {
      memory.fill(0, deltaPtr, deltaPtr + deltaBytes.length)
      core.dealloc(deltaPtr, deltaBytes.length)
    }
    previousBytes.fill(0)
    deltaBytes.fill(0)
  }
}

function appLandedAction(itemType, done, hasClientId, alreadyLanded) {
  const flags = (done ? 1 : 0) | (hasClientId ? 2 : 0) | (alreadyLanded ? 4 : 0)
  const code = callText('app_landed_action', itemType, flags)
  if (code === 0) return false
  if (code === 1) return true
  throw new Error(`SintBot binary core returned unknown App landing action ${code}`)
}

function appCompletionAction(status, matchesTurn, completed, hasEffort, retriedEffort, effortRejected) {
  const flags = (matchesTurn ? 1 : 0) | (completed ? 2 : 0) | (hasEffort ? 4 : 0) |
    (retriedEffort ? 8 : 0) | (effortRejected ? 16 : 0)
  const code = callText('app_completion_action', status, flags)
  if (code >= 0 && code <= 4) return code
  throw new Error(`SintBot binary core returned unknown App completion action ${code}`)
}

// The host owns opaque turn IDs; the core selects which completion can settle
// the active turn or be retained until turn/start returns its ID.
function appCompletionNoticeAction({ threadMatches, hasTurnId, activeTurn, activeTurnMatches, pendingStart, completed }) {
  const flags = (threadMatches ? 1 : 0) | (hasTurnId ? 2 : 0) | (activeTurn ? 4 : 0) |
    (activeTurnMatches ? 8 : 0) | (pendingStart ? 16 : 0) | (completed ? 32 : 0)
  const code = core.app_completion_notice_action(flags)
  if (code >= 0 && code <= 2) return code
  throw new Error(`SintBot binary core returned unknown App completion notice action ${code}`)
}

function manifestFeatures(features) {
  const keys = ['boards', 'cardPinned', 'download', 'editRecall', 'history', 'imagen',
    'noticeCard', 'plainSend', 'react', 'skills', 'takeoverCard', 'mediaByPath']
  const projected = {}
  for (const key of keys) if (key !== 'mediaByPath') projected[key] = features ? features[key] : undefined
  projected.mediaMarker = features ? features.mediaMarker : undefined
  const value = coreJson('manifest_features', { features: projected }, 'select manifest platform features')
  if (!value || keys.some((key) => typeof value[key] !== 'boolean')) {
    throw new Error('SintBot binary core returned invalid manifest features')
  }
  return value
}

function systemAppendix(noReply) {
  const bytes = encoder.encode(String(noReply))
  const ptr = core.alloc(bytes.length)
  let outputPtr = 0, outputSize = 0
  try {
    new Uint8Array(core.memory.buffer).set(bytes, ptr)
    outputPtr = core.system_appendix(ptr, bytes.length)
    if (!outputPtr) throw new Error('SintBot binary core could not render group appendix')
    const buffer = core.memory.buffer
    if (outputPtr + 4 > buffer.byteLength) throw new Error('SintBot binary core returned invalid group appendix')
    const length = new DataView(buffer).getUint32(outputPtr, true)
    outputSize = length + 4
    if (outputPtr + outputSize > buffer.byteLength) throw new Error('SintBot binary core returned invalid group appendix')
    return decoder.decode(new Uint8Array(buffer, outputPtr + 4, length))
  } finally {
    const memory = new Uint8Array(core.memory.buffer)
    if (outputPtr && outputSize && outputPtr + outputSize <= memory.length) memory.fill(0, outputPtr, outputPtr + outputSize)
    if (outputPtr && outputSize) core.dealloc(outputPtr, outputSize)
    memory.fill(0, ptr, ptr + bytes.length)
    core.dealloc(ptr, bytes.length)
    bytes.fill(0)
  }
}

function codexEffortRejection(result) {
  const value = result && { isError: result.isError, effortRejected: result.effortRejected, text: result.text }
  const code = callText('codex_effort_rejection', JSON.stringify(value))
  if (code === 0) return false
  if (code === 1) return true
  throw new Error(`SintBot binary core returned unknown Codex effort decision ${code}`)
}

function parseResetFields(text) {
  const value = coreJson('parse_reset_fields', String(text || ''), 'parse reset time')
  if (value !== null && (!value || typeof value !== 'object' || Array.isArray(value) ||
      (value.month !== null && !Number.isInteger(value.month)) ||
      (value.day !== null && !Number.isInteger(value.day)) ||
      !Number.isInteger(value.hour) || !Number.isInteger(value.minute) ||
      (value.zone !== null && typeof value.zone !== 'string'))) {
    throw new Error('SintBot binary core returned invalid reset time')
  }
  return value
}

function chooseResetEpoch(now, primary, nextYear, dated) {
  const result = core.choose_reset_epoch(now, primary, nextYear, Number(!!dated))
  return Number.isNaN(result) ? null : result
}

function wecomGatePrompt(input) {
  const value = coreJson('wecom_gate_prompt', input, 'render WeCom gate prompt')
  if (!value || typeof value.system !== 'string' || typeof value.user !== 'string') {
    throw new Error('SintBot binary core returned invalid WeCom gate prompt')
  }
  return value
}

function manifestHeader(input) {
  const lines = coreJson('manifest_header', input, 'render manifest header')
  if (!Array.isArray(lines) || !lines.every((line) => typeof line === 'string')) {
    throw new Error('SintBot binary core returned invalid manifest header')
  }
  return lines
}

function manifestContext(input) {
  const lines = coreJson('manifest_context', input, 'render manifest context')
  if (!Array.isArray(lines) || !lines.every((line) => typeof line === 'string')) {
    throw new Error('SintBot binary core returned invalid manifest context')
  }
  return lines
}

function manifestSkills(input) {
  const lines = coreJson('manifest_skills', input, 'render manifest platform skills')
  if (!Array.isArray(lines) || !lines.every((line) => typeof line === 'string')) throw new Error('SintBot binary core returned invalid manifest platform skills')
  return lines
}

function manifestStyleBoard(input) {
  const lines = coreJson('manifest_style_board', input, 'render manifest style and board rules')
  if (!Array.isArray(lines) || !lines.every((line) => typeof line === 'string')) throw new Error('SintBot binary core returned invalid manifest style and board rules')
  return lines
}

function manifestImagenAsset(input) {
  const lines = coreJson('manifest_imagen_asset', input, 'render manifest image and asset rules')
  if (!Array.isArray(lines) || !lines.every((line) => typeof line === 'string')) throw new Error('SintBot binary core returned invalid manifest image and asset rules')
  return lines
}

function manifestRuntime(input) {
  const lines = coreJson('manifest_runtime', input, 'render manifest runtime rules')
  if (!Array.isArray(lines) || !lines.every((line) => typeof line === 'string')) throw new Error('SintBot binary core returned invalid manifest runtime rules')
  return lines
}

function imagenPrompt(input) {
  const value = coreJson('imagen_prompt', input, 'render image prompt')
  if (typeof value !== 'string') throw new Error('SintBot binary core returned invalid image prompt')
  return value
}

function turnPrompt(input) {
  const value = coreJson('turn_prompt', input, 'render turn prompt')
  if (typeof value !== 'string') throw new Error('SintBot binary core returned invalid turn prompt')
  return value
}

function compactEvent(subtype) {
  const code = callText('compact_event', subtype)
  if (code === 0) return false
  if (code === 1) return true
  throw new Error(`SintBot binary core returned unknown compaction decision ${code}`)
}

function engineQueueStep(state, event) {
  const value = coreJson('engine_queue_step', { state, event }, 'advance engine queue')
  if (!value || !value.state || !Array.isArray(value.state.queue) ||
      !Array.isArray(value.effects) || !Number.isInteger(value.runLen) ||
      !Number.isInteger(value.visibleQueue)) throw new Error('SintBot binary core returned invalid engine queue transition')
  return value
}

function engineSlotsStep(state, event) {
  const value = coreJson('engine_slots_step', { state, event }, 'advance engine slots')
  if (!value || !value.state || typeof value.state !== 'object' ||
      !Array.isArray(value.state.waiters) || !Array.isArray(value.effects) ||
      value.effects.some((effect) => !effect || !['grant', 'reject'].includes(effect.type) || typeof effect.id !== 'string')) {
    throw new Error('SintBot binary core returned invalid engine slots transition')
  }
  return value
}

function engineTurnStep(state, event) {
  const value = coreJson('engine_turn_step', { state, event }, 'advance engine turn identity')
  if (!value || !value.state || Array.isArray(value.state) || typeof value.state !== 'object' ||
      !Number.isSafeInteger(value.state.epoch) || value.state.epoch < 0 ||
      !(value.state.active === null || (Number.isSafeInteger(value.state.active) && value.state.active > 0)) ||
      !Array.isArray(value.effects) || value.effects.some((effect) => !effect ||
        !['turnToken', 'effectAllowed'].includes(effect.type) ||
        !Number.isSafeInteger(effect.type === 'turnToken' ? effect.value : effect.turnToken))) {
    throw new Error('SintBot binary core returned invalid engine turn transition')
  }
  return value
}

function engineSessionStep(state, event) {
  const value = coreJson('engine_session_step', { state, event }, 'advance engine session')
  const next = value && value.state
  if (!next || Array.isArray(next) || typeof next !== 'object' ||
      !Number.isSafeInteger(next.epoch) || next.epoch < 0 ||
      typeof next.closeSeen !== 'boolean' || typeof next.settled !== 'boolean' ||
      !Array.isArray(value.effects) || value.effects.some((effect) => !effect ||
        !['writeSession', 'markTainted', 'resetSessionAndStats'].includes(effect.type))) {
    throw new Error('SintBot binary core returned invalid engine session transition')
  }
  return value
}

function engineHandoffStep(state, event) {
  const value = coreJson('engine_handoff_step', { state, event }, 'advance engine handoff')
  const next = value && value.state
  if (!next || Array.isArray(next) || typeof next !== 'object' ||
      !['idle', 'running', 'releasing', 'handoff', 'sealed'].includes(next.phase) ||
      !(next.turnToken === null || (Number.isSafeInteger(next.turnToken) && next.turnToken > 0)) ||
      ![0, 1].includes(next.attempt) || !Array.isArray(next.acceptedReceiptIds) ||
      !(next.nextJobId === null || typeof next.nextJobId === 'string') ||
      !Array.isArray(value.effects) || value.effects.some((effect) => !effect ||
        !['attemptQueueRelease', 'retryQueueRelease', 'sealGroup', 'notifyAccepted',
          'holdHandoff', 'scheduleDispatch', 'clearHandoff', 'dispatch'].includes(effect.type))) {
    throw new Error('SintBot binary core returned invalid engine handoff transition')
  }
  return value
}

function engineIntakeStep(state, event) {
  const value = coreJson('engine_intake_step', { state, event }, 'advance engine intake')
  const next = value && value.state
  if (!next || Array.isArray(next) || typeof next !== 'object' ||
      !Number.isSafeInteger(next.watermark) || next.watermark < 0 ||
      !Array.isArray(next.seen) || typeof next.unboundNotified !== 'boolean' ||
      !(next.pending === null || (next.pending && typeof next.pending === 'object' &&
        typeof next.pending.key === 'string' && Number.isSafeInteger(next.pending.at) &&
        Number.isSafeInteger(next.pending.watermark))) ||
      !Array.isArray(value.effects) || value.effects.some((effect) => !effect ||
        !['notifyOrphan', 'sendUnboundGuide', 'clearQueue', 'handleCommand',
          'persistReceipt', 'dispatch'].includes(effect.type))) {
    throw new Error('SintBot binary core returned invalid engine intake transition')
  }
  return value
}

function engineLifecycleStep(state, event) {
  const value = coreJson('engine_lifecycle_step', { state, event }, 'advance engine lifecycle')
  if (!value || !value.state || Array.isArray(value.state) || typeof value.state !== 'object' ||
      !Array.isArray(value.effects) || value.effects.some((effect) => !effect || typeof effect.type !== 'string')) {
    throw new Error('SintBot binary core returned invalid engine lifecycle transition')
  }
  return value
}

function engineTerminalStep(state, event) {
  const value = coreJson('engine_terminal_step', { state, event }, 'advance engine terminal state')
  const next = value && value.state
  const outcome = next && next.outcome
  const fields = ['silent', 'nothingProduced', 'sideEffects', 'sessionMissing',
    'lostRetry', 'network', 'quotaError', 'resumed']
  if (!next || next.finalized !== true || !outcome ||
      !['stopped', 'error', 'no-reply', 'empty', 'ok'].includes(outcome.status) ||
      fields.some((field) => typeof outcome[field] !== 'boolean') ||
      !Array.isArray(value.effects) || value.effects.some((effect) => !effect ||
        !['markTainted', 'clearTainted', 'clearExhausted', 'verifyTurn'].includes(effect.type) ||
        (effect.type === 'verifyTurn' && typeof effect.success !== 'boolean'))) {
    throw new Error('SintBot binary core returned invalid engine terminal transition')
  }
  return value
}

function engineSteerStep(state, event) {
  const value = coreJson('engine_steer_step', { state, event }, 'advance Codex follow-up')
  if (!value || !value.state || Array.isArray(value.state) || typeof value.state !== 'object' ||
      !Array.isArray(value.state.entries) || !Array.isArray(value.effects) ||
      value.effects.some((effect) => !effect || typeof effect.type !== 'string')) {
    throw new Error('SintBot binary core returned invalid Codex follow-up transition')
  }
  return value
}

function engineRecoveryStep(event) {
  const value = coreJson('engine_recovery_step', event, 'advance engine recovery')
  if (!value || !Array.isArray(value.effects)) throw new Error('SintBot binary core returned invalid engine recovery transition')
  return value
}

function engineFailoverStep(event) {
  const value = coreJson('engine_failover_step', event, 'advance engine failover')
  if (!value || !Array.isArray(value.effects)) throw new Error('SintBot binary core returned invalid engine failover transition')
  return value
}

// This stateful C2 entry is deliberately outside guarded(): a failed step may
// have mutated WASM memory before throwing, so later events must wait for an
// explicit instance rebuild from the host's last committed state.
function engineStep(state, event, admission = null) {
  if (engineStepPoisoned) throw new Error('SintBot binary core C2 state needs recovery')
  if (!state || ![1, 2].includes(state.version) || !Number.isSafeInteger(state.seq) || state.seq < 0 ||
      !state.lanes || typeof state.lanes !== 'object' || Array.isArray(state.lanes) ||
      !event || typeof event.id !== 'string' || !event.id ||
      typeof event.domain !== 'string' || !event.domain ||
      typeof event.scope !== 'string' || !event.scope ||
      !Number.isSafeInteger(event.expectedCursor) || event.expectedCursor !== state.seq ||
      !event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload) ||
      (state.version === 1 && admission !== null) ||
      (state.version === 2 && (!admission || admission.version !== 1 ||
        admission.cursor !== state.seq || admission.eventId !== event.id ||
        admission.unseen !== true || Object.keys(admission).length !== 4))) {
    throw new TypeError('invalid C2 step input')
  }
  try {
    const input = state.version === 2 ? { state, event, admission } : { state, event }
    const value = coreJson('engine_step', input, 'advance C2 engine')
    if (!value || !value.state || value.state.version !== state.version ||
        !Number.isSafeInteger(value.state.seq) || value.state.seq !== state.seq + 1 ||
        !value.state.lanes || typeof value.state.lanes !== 'object' || Array.isArray(value.state.lanes) ||
        value.cursor !== value.state.seq || value.eventId !== event.id ||
        !Array.isArray(value.effects) || value.effects.some((effect, index) =>
          !effect || typeof effect !== 'object' || typeof effect.type !== 'string' ||
          effect.effectId !== `sbot-c2-effect-v1:${Buffer.byteLength(event.id)}:${event.id}:${index}`) ||
        !value.decision || typeof value.decision !== 'object' || Array.isArray(value.decision)) {
      throw new Error('SintBot binary core returned invalid C2 engine transition')
    }
    return value
  } catch (error) {
    engineStepPoisoned = true
    throw error
  }
}

function manifestPolicy(permissionMode, isCodex, allowedTools, disallowedTools) {
  const value = coreJson('manifest_policy', { permissionMode, isCodex, allowedTools, disallowedTools }, 'decide manifest permissions')
  if (!value || !Number.isInteger(value.tier) || value.tier < 0 || value.tier > 3 ||
      typeof value.full !== 'boolean' || typeof value.pushDenied !== 'boolean') {
    throw new Error('SintBot binary core returned invalid manifest policy')
  }
  return value
}

// ABI 36 JSON decisions. Each wrapper only
// checks the envelope shape the host relies on; the core owns the rules and wording.
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value)

function connectManifest(basic, userName, version, lang = 'zh') {
  const value = coreJson('connect_manifest', { basic: !!basic, userName: String(userName || ''), version: String(version || ''), lang: lang === 'en' ? 'en' : 'zh' }, 'build the Feishu connect manifest')
  if (!isObject(value) || !isObject(value.appPreset) || !isObject(value.addons) ||
      !Array.isArray(value.addons.scopes) || !Array.isArray(value.addons.events) ||
      !Array.isArray(value.addons.callbacks) || typeof value.hint !== 'string') {
    throw new Error('SintBot binary core returned an invalid connect manifest')
  }
  return value
}

// The Slack app manifest and its prefilled "create app" link. The core owns
// the scopes and events; the host only opens the link.
const SLACK_CREATE_PREFIX = 'https://api.slack.com/apps?new_app=1&manifest_json='
// The core's answer for one request. Declaring an Agent cannot be undone in
// Slack, so the manifest, the link Slack opens and the events must all say
// exactly what was asked (`agentView`), or the answer is refused.
function slackManifestShapeOk(value, agentView) {
  if (!isObject(value) || value.platform !== 'slack' || !isObject(value.manifest) || !isObject(value.manifest.features) ||
      typeof value.name !== 'string' || !value.name || typeof value.hint !== 'string' ||
      typeof value.createUrl !== 'string' || !value.createUrl.startsWith(SLACK_CREATE_PREFIX) ||
      !Array.isArray(value.scopes) || !value.scopes.every(scope => typeof scope === 'string') ||
      !Array.isArray(value.events) || typeof value.command !== 'string') return false
  const wanted = agentView === true
  let linked = null
  try { linked = JSON.parse(decodeURIComponent(value.createUrl.slice(SLACK_CREATE_PREFIX.length))) } catch { return false }
  return value.agentView === wanted && ('agent_view' in value.manifest.features) === wanted &&
    isObject(linked) && isObject(linked.features) && ('agent_view' in linked.features) === wanted &&
    value.events.includes('agent_session_stopped') === wanted
}

// `agentView` declares the app as a Slack Agent; it is opt-in and off by default.
function connectSlackManifest(name = '', { agentView = false } = {}) {
  const value = coreJson('connect_manifest', { platform: 'slack', name: String(name || ''), agentView: agentView === true }, 'build the Slack app manifest')
  if (!slackManifestShapeOk(value, agentView)) throw new Error('SintBot binary core returned an invalid Slack app manifest')
  return value
}

function connectPlan(step, { basic = false, status = null, code = null, msg = '', observed = {} } = {}) {
  const value = coreJson('connect_plan', { step, basic: !!basic, status, code, msg: String(msg || ''), observed: isObject(observed) ? observed : {} }, `decide the connect step ${step}`)
  if (!isObject(value) || !['ok', 'stop', 'wait', 'warn'].includes(value.verdict) || typeof value.notice !== 'string' ||
      !(value.next === null || typeof value.next === 'string') ||
      !(value.retryAfterMs === null || Number.isSafeInteger(value.retryAfterMs)) ||
      ((step === 'slack-proxy' || step === 'proxy') && !(value.verdict === 'ok'
        ? isObject(value.proxy) && typeof value.proxy.url === 'string' && typeof value.proxy.noProxy === 'string'
        : value.verdict === 'stop' && value.notice !== '' && value.proxy === null)) ||
      (step === 'proxy-offer' && !(value.verdict === 'ok' && isObject(value.offer) &&
        Array.isArray(value.offer.platforms) && value.offer.platforms.every(name => typeof name === 'string') &&
        ['url', 'source', 'note'].every(key => typeof value.offer[key] === 'string')))) {
    throw new Error('SintBot binary core returned an invalid connect decision')
  }
  return value
}

function connectConfig(input) {
  const value = coreJson('connect_config', input, 'build the Feishu connect configuration')
  if (!isObject(value) || typeof value.ok !== 'boolean' ||
      (value.ok && (!isObject(value.config) || typeof value.readme !== 'string')) ||
      (!value.ok && typeof value.error !== 'string')) {
    throw new Error('SintBot binary core returned an invalid connect configuration')
  }
  return value
}

function qrMatrix(text, ec = 'M') {
  const value = coreJson('qr_matrix', { text: String(text), ec }, 'encode a QR code')
  if (!isObject(value) || !Number.isInteger(value.size) || !Array.isArray(value.rows) ||
      value.rows.length !== value.size || value.rows.some(row => typeof row !== 'string' || row.length !== value.size)) {
    throw new Error('SintBot binary core returned an invalid QR matrix')
  }
  return value
}

// extra: route facts beside the answer (ABI 65 `claude/endpoint`: { answered }).
function usageParse(provider, source, status, body, now = Date.now(), extra = {}) {
  const value = coreJson('usage_parse', { ...extra, provider, source, status, body, now }, `parse ${provider} ${source} usage`)
  if (!isObject(value) || typeof value.ok !== 'boolean' ||
      (value.ok && !Array.isArray(value.windows)) || (!value.ok && typeof value.error !== 'string')) {
    throw new Error('SintBot binary core returned an invalid usage result')
  }
  return value
}

// ABI 37: idle compaction rules. The host
// only spawns, stops and logs; start/skip and settle outcomes are decided here.
function idleCompactPlan(input) {
  const value = coreJson('idle_compact_plan', input, 'plan idle compaction')
  if (!isObject(value) || typeof value.start !== 'boolean' || !Number.isFinite(value.at) ||
      typeof value.reason !== 'string' || typeof value.keep !== 'string' || !Number.isFinite(value.maxMs)) {
    throw new Error('SintBot binary core returned an invalid idle compaction plan')
  }
  return value
}

function idleCompactSettle(input) {
  const value = coreJson('idle_compact_settle', input, 'settle idle compaction')
  if (!isObject(value) || !['compacted', 'stopped', 'failed'].includes(value.status) ||
      !Number.isFinite(value.fails) || typeof value.notice !== 'string' ||
      (value.ctx !== null && !Number.isFinite(value.ctx)) || (value.restUntil !== null && !Number.isFinite(value.restUntil))) {
    throw new Error('SintBot binary core returned an invalid idle compaction result')
  }
  return value
}

function envConflicts(input) {
  const value = coreJson('env_conflicts', input, 'check environment conflicts')
  if (!isObject(value) || !Array.isArray(value.warnings) ||
      value.warnings.some(w => !isObject(w) || typeof w.key !== 'string' || typeof w.where !== 'string' || typeof w.reason !== 'string')) {
    throw new Error('SintBot binary core returned an invalid environment check')
  }
  return value
}

// ABI 38: Slack display rules. Each wrapper only checks the envelope shape the
// host relies on; which messages are marked or noted, what the record says
// and when a shared app connection is reported are decided by the core.
const isStringList = value => Array.isArray(value) && value.every(item => typeof item === 'string')
const LEFTOVER_EFFECT = {
  mark: effect => typeof effect.chatId === 'string' && isStringList(effect.ids),
  record: effect => typeof effect.key === 'string' && ['noticed', 'attempting'].includes(effect.status) &&
    typeof effect.required === 'boolean',
  note: effect => typeof effect.key === 'string' && typeof effect.chatId === 'string' &&
    typeof effect.target === 'string' && ['message', 'direct'].includes(effect.wording),
}

// input.type 'scan' → { effects: [mark], stop: null | 'unreadable', need: [index] };
// 'plan' → { effects: [mark | record | note], keep: [key], compact }.
function leftoverStep(input) {
  const value = coreJson('leftover_step', input, 'decide the leftover notes')
  const effectsOk = (list, types) => Array.isArray(list) &&
    list.every(effect => isObject(effect) && types.includes(effect.type) && LEFTOVER_EFFECT[effect.type](effect))
  const ok = isObject(value) && (input?.type === 'scan'
    ? effectsOk(value.effects, ['mark']) && (value.stop === null || value.stop === 'unreadable') &&
      Array.isArray(value.need) && value.need.every(i => Number.isSafeInteger(i) && i >= 0 && i < input.sealed.length)
    : effectsOk(value.effects, ['mark', 'record', 'note']) && isStringList(value.keep) && typeof value.compact === 'boolean')
  if (!ok) throw new Error('SintBot binary core returned invalid leftover notes')
  return value
}

// The host keeps the warning by `change` alone and passes it back as
// `flagged`, so the two must tell the same story: each change names the state
// it leaves (and the one it starts from); `none` leaves it as it was.
const SHARED_CHANGE = { none: null, first: [false, false], raised: [false, true], still: [true, true], cleared: [true, false] }
const sharedChangeOk = (change, before, after) => Object.hasOwn(SHARED_CHANGE, change) &&
  (SHARED_CHANGE[change] ? SHARED_CHANGE[change][0] === before && SHARED_CHANGE[change][1] === after : after === before)

// One greeting's count of the app's connections against the host's own.
function sharedConnectionStep(input) {
  const value = coreJson('shared_connection_step', input, 'check the shared app connections')
  if (!isObject(value) || !['ok', 'wait', 'warn'].includes(value.verdict) ||
      !Number.isSafeInteger(value.streak) || value.streak < 0 || typeof value.flagged !== 'boolean' ||
      !sharedChangeOk(value.change, input?.flagged === true, value.flagged) ||
      !(value.others === null || Number.isFinite(value.others)) ||
      !Number.isFinite(value.recheckMs) || value.recheckMs < 0) {
    throw new Error('SintBot binary core returned an invalid shared connection check')
  }
  return value
}

// A trap or exhausted stack can leave the instance's own stack pointer wrong, and
// C1 calls hold no state, so the next call simply gets a fresh instance.
function guarded(fn) {
  return (...args) => {
    try {
      return fn(...args)
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError || error instanceof RangeError) boot()
      throw error
    }
  }
}

function followupCall(name, value) {
  let ptr = 0, size = 0
  try {
    ptr = callText(name, JSON.stringify(value))
    if (!ptr) throw new Error('Follow-up core rejected protocol state')
    size = new DataView(core.memory.buffer).getUint32(ptr, true) + 4
    return JSON.parse(decoder.decode(new Uint8Array(core.memory.buffer, ptr + 4, size - 4)))
  } finally {
    if (ptr && size) { new Uint8Array(core.memory.buffer).fill(0, ptr, ptr + size); core.dealloc(ptr, size) }
  }
}
function followupEnabled(group, runner) { return followupCall('followup_policy', { group, runner }) }
function claudeFollowupStep(state, event) { return followupCall('claude_followup_step', { state, event }) }

const entries = { followupEnabled, claudeFollowupStep, classifyError, routeBackend, sandboxTier, appErrorOverride, appNormalizeItem, appStreamTail, appNoticeAction, appDeltaNext, appLandedAction, appCompletionAction, appCompletionNoticeAction, manifestFeatures, manifestHeader, manifestContext, manifestSkills, manifestStyleBoard, manifestImagenAsset, manifestRuntime, manifestPolicy, systemAppendix, codexEffortRejection, wecomGatePrompt, imagenPrompt, turnPrompt, compactEvent, engineQueueStep, engineSlotsStep, engineTurnStep, engineSessionStep, engineHandoffStep, engineIntakeStep, engineLifecycleStep, engineTerminalStep, engineSteerStep, engineRecoveryStep, engineFailoverStep, parseResetFields, chooseResetEpoch, codexBuildPrompt, codexBuildArgs, appUsageFromTotal, settleUsage, appBuildRequest, claudeBaseSkillAllows, claudeBuildArgs, claudePluginAllowRules, claudeNormalizeEvent, codexNormalizeEvent, codexParseError, connectManifest, connectSlackManifest, connectPlan, connectConfig, qrMatrix, usageParse, envConflicts, idleCompactPlan, idleCompactSettle, leftoverStep, sharedConnectionStep }
for (const name of Object.keys(entries)) entries[name] = guarded(entries[name])


// ABI 39: scheduled tasks. The host keeps
// the task definitions and the fire ledger and tells the time; the core
// decides whether a due occurrence fires ("due"), what a turn started by a
// scheduled task may do ("turn") and how a finished occurrence reads
// ("result"). ABI 56: what follows a script's run ("script"), whether the
// conversation can take the turn it is handed ("admit"), what the agent is
// told ("prompt") and how the occurrence then reads ("handover"). Malformed
// input is refused.
function scheduleStep(input) {
  const value = coreJson('schedule_step', input, 'decide a scheduled task step')
  const type = input && input.type
  const ok = isObject(value) && (
    type === 'due' ? ['fire', 'skip'].includes(value.decision) &&
      (value.reason === null || typeof value.reason === 'string') &&
      typeof value.record === 'boolean' && typeof value.retire === 'boolean'
    : type === 'turn' ? typeof value.followups === 'boolean' &&
      (value.speed === null || ['fast', 'standard'].includes(value.speed))
    : type === 'result' ? ['ok', 'failed', 'unknown', 'skipped'].includes(value.status) && value.retry === false
    // ABI 56: a script's run handed to the conversation's agent.
    : type === 'script' ? ['ok', 'failed', 'skipped'].includes(value.status) && value.retry === false &&
      ['none', 'notice', 'escalate', 'handoff'].includes(value.next)
    : type === 'admit' ? ['fire', 'skip'].includes(value.decision) &&
      (value.decision === 'fire' ? value.reason === null : typeof value.reason === 'string' && !!value.reason)
    : type === 'handover' ? ['ok', 'failed', 'unknown'].includes(value.status) && value.retry === false &&
      ['none', 'notice'].includes(value.fallback)
    : type === 'prompt' ? typeof value.text === 'string' && !!value.text
    : false)
  if (!ok) throw new Error('SintBot binary core returned an invalid schedule decision')
  return value
}

// ABI 40: unfinished turns. The host reports what it saw when a start failed
// before the executor began ("prestart") or when a turn a crash cut off is
// still running at the next start ("restart"); the core decides whether the
// turn is closed with one notice or held as unknown, and writes the notice.
// Nothing it answers grants a retry. Malformed input is refused.
const UNFINISHED_PRESTART = ['not-started', 'unknown']
const UNFINISHED_RESTART = ['interrupted', 'hold']
function unfinishedStep(input) {
  const value = coreJson('unfinished_step', input, 'decide an unfinished turn')
  const type = input && input.type
  const closes = type === 'prestart' ? value?.decision === 'not-started' : value?.decision === 'interrupted'
  const ok = isObject(value) && typeof value.reason === 'string' && value.reason !== '' &&
    (type === 'prestart' ? UNFINISHED_PRESTART.includes(value.decision) && typeof value.resetSession === 'boolean'
      : type === 'restart' ? UNFINISHED_RESTART.includes(value.decision) : false) &&
    // A closing answer always carries its notice; a hold or an unknown never does.
    (closes ? typeof value.notice === 'string' && value.notice.trim() !== '' : value.notice === null)
  if (!ok) throw new Error('SintBot binary core returned an invalid unfinished-turn decision')
  return value
}

// ABI 41 first use: the first task this
// installation finished, the self-reported source and the feedback summary.
// The host keeps the record file and reads this machine's facts; the core
// decides what counts and writes the summary. classifyErrorCode is the core's
// own error class for a turn's error text, passed back in as errCode.
function classifyErrorCode(text) {
  const code = callText('classify_error', text)
  if (!Number.isInteger(code) || code < 0 || code > 9) throw new Error('SintBot binary core returned an invalid error class')
  return code
}
function firstUseStep(state, event) {
  const value = coreJson('first_use_step', { state: state === undefined ? null : state, event }, 'decide the first-use record')
  const ok = isObject(value) && typeof value.changed === 'boolean' && (value.state === null || isObject(value.state)) &&
    (value.view === undefined || (isObject(value.view) && typeof value.view.show === 'boolean' &&
      (!value.view.show || (typeof value.view.summary === 'string' && Array.isArray(value.view.sources)))))
  if (!ok) throw new Error('SintBot binary core returned an invalid first-use decision')
  return value
}

// The brief: whether a turn carries the brief and whether a resumed Codex
// turn carries the conversation rules again. The host keeps the record with
// the conversation's session state and hands it back as it read it, with the
// facts it saw; the core decides and words the record. `facts` (optional):
// `distrust`, the flag the core last returned for this conversation, and
// `store: false` when the host keeps no records. With `distrust` the answer
// says whether to write (`write`), and a write is reported back (`wrote`).
function briefStep(state, event, facts = {}) {
  const input = { state: state === undefined ? null : state, event }
  if (facts && Object.hasOwn(facts, 'distrust')) input.distrust = facts.distrust
  if (facts && Object.hasOwn(facts, 'store')) input.store = facts.store
  const value = coreJson('brief_step', input, 'decide the brief')
  const writes = Object.hasOwn(input, 'distrust')
  const type = event?.type
  const ok = isObject(value) && (type === 'plan'
    ? ['send', 'updated', 'reteach'].every(key => typeof value[key] === 'boolean') &&
      (value.send || (!value.updated && !value.reteach))
    : type === 'wrote' ? typeof value.distrust === 'boolean'
      : typeof value.changed === 'boolean' && (value.state === null || isObject(value.state)) &&
        (!writes || typeof value.write === 'boolean') &&
        (type !== 'observe' || typeof value.compacted === 'boolean'))
  if (!ok) throw new Error('SintBot binary core returned an invalid brief decision')
  return value
}

// The group project page of the console: for each conversation, its status,
// run controls, summary flags, settings panel and removal, from the facts the
// server reports (configuration, live state, allow list). The page draws the
// codes and keeps every word itself.
const GROUP_CONTROLS = ['say', 'fresh', 'pause', 'stop']
function groupsView(input) {
  const value = coreJson('groups_view', input, 'decide the group page')
  const count = Array.isArray(input?.groups) ? input.groups.length : -1
  const ok = isObject(value) && typeof value.filter === 'boolean' && Array.isArray(value.groups) &&
    value.groups.length === count && value.groups.every((group, i) => isObject(group) &&
      group.chatId === input.groups[i]?.chatId && typeof group.status === 'string' &&
      Array.isArray(group.controls) && group.controls.length === GROUP_CONTROLS.length &&
      group.controls.every((control, at) => isObject(control) && control.id === GROUP_CONTROLS[at] &&
        typeof control.kind === 'string' && typeof control.on === 'boolean' &&
        (control.why === null || typeof control.why === 'string')) &&
      isStringList(group.panel) && isObject(group.remove))
  if (!ok) throw new Error('SintBot binary core returned an invalid group page')
  return value
}

// ABI 61: the console's conversation record. "keep": whether a line that
// passed through a platform adapter is stored and as what, from the facts of
// that one call. "page": the blocks one page of the record is drawn with,
// from its lines' metadata (no bodies); each block names its line by index.
// ABI 62: "media", the images a message's markers name and its words without
// them; "gallery", how many columns and tiles the images of one message take;
// a turn block's "sent", the images the service sent it shows. ABI 68:
// "files", how each file under a turn is shown; "paths", the project files an answer names.
// ABI 69: a running turn's "status" part; "quote", the message a console line
// that quotes words is sent as; "quoted", that quote found again.
const MEDIA_TOKEN = /^[A-Za-z0-9_-]{1,160}$/, MEDIA_NAME = /^(?!\.)[A-Za-z0-9_.-]{1,128}$/
const CONVERSATION_SHOW = { turn: 'turn', in: 'in', out: 'out' }
function conversationStep(input) {
  const value = coreJson('conversation_step', input, 'decide the conversation record')
  let ok = isObject(value)
  if (ok && input?.op === 'keep') {
    ok = typeof value.keep === 'boolean' && (value.keep
      ? ['in', 'out'].includes(value.as) && ['plain', 'note'].includes(value.tone)
      : value.as === null && value.tone === null)
  } else if (ok && input?.op === 'attach') {
    ok = typeof value.text === 'string' && value.text.length > 0
  } else if (ok && input?.op === 'attached') {
    ok = typeof value.text === 'string' && isStringList(value.ids) && value.ids.every(id => /^[0-9a-f]{32}$/.test(id))
  } else if (ok && input?.op === 'media') {
    ok = typeof value.text === 'string' && Array.isArray(value.refs) && value.refs.length <= 50 && value.refs.every(ref => isObject(ref) &&
      (ref.kind === 'feishu' ? MEDIA_TOKEN.test(ref.message) && MEDIA_TOKEN.test(ref.key) : ref.kind === 'inbox' && MEDIA_NAME.test(ref.name)))
  } else if (ok && input?.op === 'gallery') {
    ok = [1, 2, 3].includes(value.cols) && Number.isSafeInteger(value.shown) && value.shown >= 1 && value.shown <= 6 &&
      Number.isSafeInteger(value.more) && value.more >= 0
  } else if (ok && input?.op === 'files') {
    // ABI 68: how each file under a turn is shown, one for each asked about.
    const asked = Array.isArray(input?.items) ? input.items.length : -1, named = input?.named === true
    ok = Array.isArray(value.items) && value.items.length === asked && value.items.every(item => isObject(item) &&
      ['image', 'video', 'audio', 'file'].includes(item.show) && typeof item.open === 'boolean' &&
      (named ? typeof item.listed === 'boolean' : item.listed === undefined)) &&
      (!named || value.items.filter(item => item.listed).length <= 8)
  } else if (ok && input?.op === 'quote') {
    ok = typeof value.text === 'string' && value.text.length > 0 && /^> (引用 |Quoting )/.test(value.text)
  } else if (ok && input?.op === 'quoted') {
    ok = typeof value.text === 'string' && (value.quote === null || (isObject(value.quote) &&
      ['who', 'when', 'said'].every(key => typeof value.quote[key] === 'string' && value.quote[key].length > 0)))
  } else if (ok && input?.op === 'paths') {
    // ABI 68: the project files an answer names, relative, with `/`, never leaving the folder or hidden.
    ok = isStringList(value.paths) && value.paths.length <= 32 && value.paths.every(rel => rel.length > 0 && rel.length <= 1024 &&
      !rel.startsWith('/') && rel.split('/').every(part => part.length > 0 && !part.startsWith('.')))
  } else if (ok) {
    const sent = Array.isArray(input?.sent) ? input.sent.length : 0
    const lines = Array.isArray(input?.lines) ? input.lines : []
    const at = index => Number.isSafeInteger(index) && index >= 0 && index < lines.length
    ok = Array.isArray(value.blocks) && value.blocks.every(block => isObject(block) && at(block.line) &&
      CONVERSATION_SHOW[lines[block.line]?.t] === block.show && typeof block.tone === 'string' &&
      (block.show !== 'turn' || (['busy', 'ok', 'off', 'att'].includes(block.tone) &&
        (block.tag === null || typeof block.tag === 'string') && isStringList(block.parts) &&
        Array.isArray(block.notes) && block.notes.every(note => at(note) && lines[note].t === 'out') &&
        Array.isArray(block.sent) && block.sent.every(i => Number.isSafeInteger(i) && i >= 0 && i < sent))))
  }
  if (!ok) throw new Error('SintBot binary core returned an invalid conversation step')
  return value
}

// The overview's model usage card: one cell per model with its rows, and the
// one-line summary, from each model's usage facts as the host has them (the
// raw results of the usage queries). The page draws the codes and numbers.
// ABI 63: each model's `at` (when its facts were fetched) in, the card's `at`
// out, the oldest of the models drawn, or null.
const isCount = value => Number.isSafeInteger(value) && value >= 0
function usageView(input) {
  const value = coreJson('usage_view', input, 'decide the usage card')
  const ok = isObject(value) && Array.isArray(value.cells) && Array.isArray(value.summary) &&
    value.cells.every(cell => isObject(cell) && typeof cell.name === 'string' && isCount(cell.groups) && Array.isArray(cell.rows) &&
      cell.rows.every(row => isObject(row) && ['window', 'amount', 'note'].includes(row.type))) &&
    value.summary.every(item => isObject(item) && typeof item.name === 'string' && typeof item.kind === 'string') &&
    isCount(value.attention) && typeof value.attentionLevel === 'string' && isCount(value.refreshMs) && value.refreshMs >= 10_000 &&
    (value.at === null || isCount(value.at))
  if (!ok) throw new Error('SintBot binary core returned an invalid usage card')
  return value
}

// The overview's disk and memory line: the free space and the system's memory
// figures as the host read them in (null for what it could not read), the
// items to draw out. Sizes come written out; the page draws the codes.
const isSize = value => isObject(value) && typeof value.n === 'string' && ['TB', 'GB', 'MB'].includes(value.unit)
function machineView(input) {
  const value = coreJson('machine_view', input, 'decide the machine line')
  const ok = isObject(value) && isCount(value.refreshMs) && value.refreshMs >= 10_000 && Array.isArray(value.items) &&
    value.items.every(item => isObject(item) && ['', 'warn', 'crit'].includes(item.level) && isSize(item.total) &&
      (item.id === 'disk' ? isSize(item.free) : item.id === 'memory' && isCount(item.percent) && item.percent <= 100))
  if (!ok) throw new Error('SintBot binary core returned an invalid machine line')
  return value
}

// Who may resume a held conversation: the facts of the request (where it came
// from, the platform, the sender, the admin list as configured) in, the answer out.
function resumeCheck(input) {
  const value = coreJson('resume_check', input, 'decide who may resume')
  if (!isObject(value) || typeof value.allow !== 'boolean' || !(value.why === null || typeof value.why === 'string') ||
      value.allow !== (value.why === null)) {
    throw new Error('SintBot binary core returned an invalid resume decision')
  }
  return value
}

// What the console says about the service's proxy and what it offers to do
// (use the system proxy, restart), from what the host read: the system's
// languages and proxy settings, the proxy in use, saved and saved at start,
// whether the saved one answers, and how this service runs. The page draws
// the codes.
function proxyView(input) {
  const value = coreJson('proxy_view', input, 'decide the proxy notice')
  if (!isObject(value) || !(value.notice === null || typeof value.notice === 'string') || typeof value.level !== 'string' ||
      typeof value.url !== 'string' || typeof value.apply !== 'boolean' || typeof value.pending !== 'boolean' ||
      !['ready', 'busy', 'manual'].includes(value.restart)) {
    throw new Error('SintBot binary core returned an invalid proxy notice')
  }
  return value
}

// What a model card reaches and how a turn on it goes out. Three steps:
// `card` says what the card is (the signed-in account, the maker's own
// endpoint, a third-party endpoint of its own, or one named in Claude Code's
// settings) and what a turn on it carries: variables for its process and
// settings for its settings file. `direct` gives the service's proxy
// exceptions from the ones it has apart from these hosts and how each host's
// direct connection has gone. `models` (ABI 64) gives which of the models a
// custom endpoint lists a conversation can be set to. The host reads, tries
// and counts; no more.
const ENDPOINT_KINDS = ['subscription', 'official', 'endpoint', 'own-settings']
function endpointStep(input) {
  const value = coreJson('endpoint_step', input, 'decide how a model endpoint is reached')
  const strings = map => isObject(map) && Object.values(map).every(item => typeof item === 'string')
  const type = isObject(input) ? input.type : ''
  const ok = type === 'direct'
    ? isObject(value) && typeof value.noProxy === 'string' && Array.isArray(value.added) && value.added.every(host => typeof host === 'string' && host)
    : type === 'models'
      ? isObject(value) && Array.isArray(value.models) && value.models.every(id => typeof id === 'string' && id) &&
        (value.aliasOf === undefined || (isObject(value.aliasOf) && Object.values(value.aliasOf).every(id => typeof id === 'string' && id)))
    // ABI 70: the models of the OpenAI image interface the endpoint lists, the one to use first.
    : type === 'images'
      ? isObject(value) && Array.isArray(value.images) && value.images.every(id => typeof id === 'string' && id)
    : isObject(value) && ENDPOINT_KINDS.includes(value.kind) && typeof value.thirdParty === 'boolean' && typeof value.host === 'string' &&
      strings(value.env) && (value.settings === null || isObject(value.settings))
  if (!ok) throw new Error('SintBot binary core returned an invalid endpoint decision')
  return value
}

// The robot browser (ABI 58): how it starts, which port it takes, how a turn's
// executor reaches it, when it goes to sleep and what the console shows; and
// (ABI 59) which sign-ins are kept watch of, when they are looked at and what
// a look says. The host finds the program,
// starts and stops it and reads what listens; every rule is the core's.
const BROWSER_STATES = Object.freeze(['off', 'no-chrome', 'busy', 'ready', 'asleep', 'down', 'failed'])
const BROWSER_LIGHTS = Object.freeze(['off', 'busy', 'ok', 'error'])
function browserStep(input) {
  const value = coreJson('browser_step', input, 'decide the robot browser')
  const strings = list => Array.isArray(list) && list.every(item => typeof item === 'string' && item)
  const type = isObject(input) ? input.type : ''
  const ok = !isObject(value) ? false
    : type === 'launch' ? (value.ok === true ? strings(value.args) && Number.isSafeInteger(value.waitMs) && value.waitMs > 0
      : value.ok === false && ['no-chrome', 'data-dir'].includes(value.reason))
    : type === 'port' ? value.port === null || (Number.isSafeInteger(value.port) && value.port >= 1024 && value.port <= 65535)
    : type === 'tools' ? (input.runner === 'codex' ? strings(value.overrides)
      : isObject(value.mcpConfig) && isObject(value.mcpConfig.mcpServers))
    : type === 'view' ? typeof value.show === 'boolean' && BROWSER_STATES.includes(value.state) && BROWSER_LIGHTS.includes(value.light) &&
      typeof value.reason === 'string' && typeof value.canToggle === 'boolean' && typeof value.canOpen === 'boolean' &&
      typeof value.checked === 'boolean' && typeof value.carry === 'boolean' &&
      (value.port === null || Number.isSafeInteger(value.port)) && typeof value.version === 'string'
    : type === 'idle' ? typeof value.sleep === 'boolean' && (value.afterMs === null || (Number.isSafeInteger(value.afterMs) && value.afterMs >= 0)) &&
      !(value.sleep && value.afterMs !== null)
    // ABI 59: the day's look at kept sign-ins.
    : type === 'watch' ? (value.ok === false ? ['url', 'full', 'load'].includes(value.reason)
      : value.ok === true && typeof value.url === 'string' && !!value.url &&
        (input.landed === null ? true : typeof value.base === 'string' && !!value.base && typeof value.name === 'string' && !!value.name))
    : type === 'check' ? typeof value.run === 'boolean' && typeof value.wake === 'boolean' && !(value.wake && !value.run) &&
      (value.afterMs === null || (Number.isSafeInteger(value.afterMs) && value.afterMs > 0))
    : type === 'verdict' ? ['in', 'out'].includes(value.state) && typeof value.seen === 'boolean' &&
      (value.notice === null || (isObject(value.notice) && typeof value.notice.title === 'string' && !!value.notice.title &&
        typeof value.notice.body === 'string' && !!value.notice.body))
    : type === 'sites' ? (value.health === null || (isObject(value.health) && ['ok', 'warn', 'fail'].includes(value.health.status) &&
        typeof value.health.code === 'string' && !!value.health.code && Array.isArray(value.health.names) &&
        value.health.names.every(name => typeof name === 'string'))) &&
      Array.isArray(value.rows) && value.rows.every(row => isObject(row) && typeof row.url === 'string' && typeof row.name === 'string' &&
        ['in', 'out'].includes(row.state) && (row.atMs === null || Number.isSafeInteger(row.atMs))) &&
      Number.isSafeInteger(value.refreshMs) && value.refreshMs > 0
    : false
  if (!ok) throw new Error('SintBot binary core returned an invalid browser decision')
  return value
}

// Which MCP servers a Claude Code conversation leaves out, from what its
// panel has checked: the listed servers, the project's own, the saved
// selection, the servers whose probe is down and, when the panel is being
// saved, what is checked now. The host writes `settings` to a file and passes
// the rules on; the page draws `checked`.
const isNames = value => Array.isArray(value) && value.every(name => typeof name === 'string' && name)
function claudePluginPlan(input) {
  const value = coreJson('claude_plugin_plan', input, 'decide which plugins load')
  const ok = isObject(value) && isNames(value.checked) && isNames(value.off) && isNames(value.skipped) &&
    isNames(value.denyTools) && isNames(value.allows) && typeof value.managed === 'boolean' &&
    (value.settings === null || isObject(value.settings) && Array.isArray(value.settings.deniedMcpServers) &&
      value.settings.deniedMcpServers.every(item => isObject(item) && typeof item.serverName === 'string' && item.serverName)) &&
    (value.store === null || isObject(value.store) && isNames(value.store.off) && isNames(value.store.skills))
  if (!ok) throw new Error('SintBot binary core returned an invalid plugin plan')
  return value
}

// Whose name the console shows as this bot and which platform to ask again,
// from what the host has for each connected platform.
function identityView(input) {
  const value = coreJson('identity_view', input, 'decide the bot identity')
  const ok = isObject(value) && Array.isArray(value.fetch) && value.fetch.every(id => id === 'feishu') &&
    (value.show === null || isObject(value.show) && ['feishu', 'wecom', 'slack'].includes(value.show.platform) &&
      typeof value.show.name === 'string' && value.show.name && typeof value.show.avatar === 'string')
  if (!ok) throw new Error('SintBot binary core returned an invalid identity view')
  return value
}

// ABI 45: who is working in a running turn. The host reports what the
// executor printed about its subagents, keeps the state it gets back for the
// turn, and shows the rows of the view. Display only.
const AGENT_ID = /^[A-Za-z0-9_-]{1,80}$/
const isAgentState = value => isObject(value) && Array.isArray(value.agents) && Array.isArray(value.tools) &&
  typeof value.mainModel === 'string'
function agentsStep(input) {
  const value = coreJson('agents_step', input, 'follow the subagents of a turn')
  const ids = list => Array.isArray(list) && list.every(id => typeof id === 'string' && AGENT_ID.test(id))
  if (!isObject(value) || !isAgentState(value.state) || typeof value.changed !== 'boolean' ||
      !ids(value.started) || !ids(value.ended)) {
    throw new Error('SintBot binary core returned an invalid subagent step')
  }
  return value
}
function agentsView(input) {
  const value = coreJson('agents_view', input, 'list who is working in a turn')
  const row = item => isObject(item) && (item.role === 'main' || item.role === 'sub') &&
    typeof item.lead === 'string' && !!item.lead && typeof item.model === 'string' &&
    typeof item.effort === 'string' && (item.speed === '' || item.speed === 'fast') &&
    typeof item.title === 'string' && (item.role === 'main' ? item.ms === null : Number.isFinite(item.ms) && item.ms >= 0)
  // ABI 69: `list`, every subagent of the turn, running or ended.
  const listed = item => isObject(item) && typeof item.title === 'string' && typeof item.model === 'string' &&
    typeof item.effort === 'string' && isCount(item.depth) && Number.isFinite(item.ms) && item.ms >= 0 && typeof item.done === 'boolean'
  if (!isObject(value) || !Array.isArray(value.rows) || !value.rows.every(row) ||
      !isCount(value.running) || !isCount(value.total) || !Array.isArray(value.list) || value.list.length !== value.total || !value.list.every(listed)) {
    throw new Error('SintBot binary core returned an invalid subagent view')
  }
  return value
}

// ABI 45: which wording a turn that ended on a used-up quota is told with.
// ABI 52 adds "service-key": the key came from the service's environment.
const QUOTA_NOTICE_KINDS = ['codex-subscription', 'claude-subscription', 'key', 'service-key']
function quotaNotice(input) {
  const value = coreJson('quota_notice', input, 'choose the quota notice')
  if (!isObject(value) || !QUOTA_NOTICE_KINDS.includes(value.kind)) {
    throw new Error('SintBot binary core returned an invalid quota notice')
  }
  return value
}

// ABI 48: which wording a turn closed as a definite failure is told with; a
// failure the runner put down to the account names what to sign in again.
const FAILURE_NOTICE_KINDS = ['failure', 'codex-sign-in', 'claude-sign-in', 'key', 'service-key']
function failureNotice(input) {
  const value = coreJson('failure_notice', input, 'choose the failure notice')
  if (!isObject(value) || !FAILURE_NOTICE_KINDS.includes(value.kind)) {
    throw new Error('SintBot binary core returned an invalid failure notice')
  }
  return value
}

// ABI 52: which wording a queued message's notice is told with. A message the
// running task may still take as a follow-up is not promised a later turn.
// ABI 54: the runner's answer about follow-ups ('unanswered', 'accepts',
// 'declines') is required; a runner that declined them only lets messages wait.
const QUEUE_NOTICE_KINDS = ['queued', 'may-join']
function queueNotice(input) {
  const value = coreJson('queue_notice', input, 'choose the queue notice')
  if (!isObject(value) || !QUEUE_NOTICE_KINDS.includes(value.kind)) {
    throw new Error('SintBot binary core returned an invalid queue notice')
  }
  return value
}

// ABI 53: what a change of a group's backend, model, depth or speed does:
// written now when the group is idle, held for its next task while it is
// busy (the running task finishes on the setting it started with), a held
// one replaced, or dropped when the request is the setting in use.
const BRAIN_CHANGE_KINDS = ['same', 'apply', 'defer', 'replace', 'cancel']
function brainChange(input) {
  const value = coreJson('brain_change', input, 'decide the model change')
  if (!isObject(value) || !BRAIN_CHANGE_KINDS.includes(value.kind)) {
    throw new Error('SintBot binary core returned an invalid model change')
  }
  return value
}

// ABI 46: what a Claude Code stream event is to the running turn, before the
// executor's start signal and after the turn's result. The runner reports the
// event's type and subtype; the core says whether it is the start signal, an
// aside of the executor (it neither starts the turn nor counts as an effect,
// and after the result it does not reopen the turn) or the turn's own event.
const CLAUDE_EVENT_ROLES = ['start', 'aside', 'turn']
function claudeEventRole(input) {
  const value = coreJson('claude_event_role', input, 'place a Claude Code event')
  if (!isObject(value) || !CLAUDE_EVENT_ROLES.includes(value.role) ||
      (value.role === 'start' && input?.at !== 'before-start')) {
    throw new Error('SintBot binary core returned an invalid event role')
  }
  return value.role
}

// ABI 47: how a turn that ended without an answer is closed. The host passes
// the terminal event whole and what it holds from the closed runner; the core
// says whether that is a used-up quota, another definite failure (both closed
// with one notice, never redone) or neither.
const TERMINAL_CLOSURES = ['quota', 'failure', 'none']
function terminalClosure(input) {
  const value = coreJson('terminal_closure', input, 'decide how a turn without an answer closes')
  if (!isObject(value) || Object.keys(value).length !== 1 || !TERMINAL_CLOSURES.includes(value.closure)) {
    throw new Error('SintBot binary core returned an invalid terminal closure')
  }
  return value.closure
}

// Whether a message that arrives during an idle compaction waits for it.
function idleCompactHold(input) {
  const value = coreJson('idle_compact_hold', input, 'decide whether a message waits for compaction')
  if (!isObject(value) || typeof value.hold !== 'boolean' || !isCount(value.at) || !isCount(value.waitMs) || !isCount(value.etaMin) ||
      value.hold !== (value.waitMs > 0) || value.waitMs > 10 * 60_000) {
    throw new Error('SintBot binary core returned an invalid compaction hold')
  }
  return value
}

// What the context bar says about compaction: the two lines, whether one is
// running, and the last outcome.
function contextView(input) {
  const value = coreJson('context_view', input, 'decide the context bar')
  const ok = isObject(value) && Array.isArray(value.marks) &&
    value.marks.every(mark => isObject(mark) && ['idle', 'turn'].includes(mark.kind) && isCount(mark.tokens) && mark.tokens > 0) &&
    [null, 'compacting', 'holding'].includes(value.state) &&
    (value.last === null || isObject(value.last) && ['compacted', 'interrupted', 'failed'].includes(value.last.code))
  if (!ok) throw new Error('SintBot binary core returned an invalid context bar')
  return value
}

// What a model card made now starts with (the in-turn compaction line of a
// Claude Code or a Codex card, each its executor's own).
function modelDefaults(runner) {
  const value = coreJson('model_defaults', { runner }, 'decide a new model card')
  if (!isObject(value) || !isCount(value.autocompactTokens) ||
      (value.autocompactTokens !== 0 && (value.autocompactTokens < 100_000 || value.autocompactTokens > 1_000_000))) {
    throw new Error('SintBot binary core returned invalid model card defaults')
  }
  return value
}

module.exports = { ...entries, terminalClosure: guarded(terminalClosure), claudeEventRole: guarded(claudeEventRole), agentsStep: guarded(agentsStep), agentsView: guarded(agentsView), quotaNotice: guarded(quotaNotice), failureNotice: guarded(failureNotice), queueNotice: guarded(queueNotice), brainChange: guarded(brainChange), modelDefaults: guarded(modelDefaults), claudePluginPlan: guarded(claudePluginPlan), identityView: guarded(identityView), idleCompactHold: guarded(idleCompactHold), contextView: guarded(contextView), proxyView: guarded(proxyView), endpointStep: guarded(endpointStep), browserStep: guarded(browserStep), scheduleStep: guarded(scheduleStep), unfinishedStep: guarded(unfinishedStep), firstUseStep: guarded(firstUseStep), briefStep: guarded(briefStep), groupsView: guarded(groupsView), conversationStep: guarded(conversationStep), usageView: guarded(usageView), machineView: guarded(machineView), resumeCheck: guarded(resumeCheck), classifyErrorCode: guarded(classifyErrorCode), engineStep, resetBinaryCore, HUMAN_BY_KIND: HUMAN, slackManifestShapeOk }
