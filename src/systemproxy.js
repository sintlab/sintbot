'use strict'
// What this computer's system settings say about languages and proxies, as
// read: on macOS the preferred languages (AppleLanguages) and the system proxy
// settings (scutil --proxy); on Windows the user's language list and the
// Internet Settings proxy, both from the current user's registry. Reading only. Whether any of it is used, offered or
// mentioned is decided by the built-in core from these facts.
//
// Both commands are fixed system paths with fixed arguments and a short time
// limit; a command that fails, times out or prints something unreadable reads
// as "nothing known" (no languages, no settings), never as an error.
const { spawnSync } = require('node:child_process')

const SCUTIL = '/usr/sbin/scutil'
const DEFAULTS = '/usr/bin/defaults'
const REG = () => `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\reg.exe`
const WIN_PROXY_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
const WIN_LANGUAGE_KEY = 'HKCU\\Control Panel\\International\\User Profile'
const TIMEOUT_MS = 2000
const CACHE_MS = 15_000

function run(command, args, spawn = spawnSync) {
  try {
    const out = spawn(command, args, { encoding: 'utf8', timeout: TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    return out && out.status === 0 && typeof out.stdout === 'string' ? out.stdout : ''
  } catch { return '' }
}

// `defaults read -g AppleLanguages` prints a parenthesised list, one language
// per line, quoted when it holds a hyphen.
function parseLanguages(text) {
  const list = []
  for (const raw of String(text || '').split('\n')) {
    const item = raw.trim().replace(/,$/, '').replace(/^"(.*)"$/, '$1').trim()
    if (!item || item === '(' || item === ')') continue
    if (/^[A-Za-z0-9_-]{1,40}$/.test(item)) list.push(item)
  }
  return list
}

// `scutil --proxy` prints one `Key : value` per line; nested lists (the
// exceptions) are skipped. Returns null when nothing could be read.
function parseSystemProxy(text) {
  const top = {}
  let depth = 0
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim()
    if (line.endsWith('{')) { depth += 1; if (depth > 1) continue }
    if (line === '}') { depth -= 1; continue }
    if (depth !== 1) continue
    const match = /^([A-Za-z]+) : (.*)$/.exec(line)
    if (match && !match[2].endsWith('{')) top[match[1]] = match[2].trim()
  }
  if (!Object.keys(top).length && !/<dictionary>/.test(String(text || ''))) return null
  const on = key => top[key] === '1'
  const entry = prefix => ({ enabled: on(`${prefix}Enable`), host: top[`${prefix}Proxy`] || '',
    port: /^\d{1,5}$/.test(top[`${prefix}Port`] || '') ? Number(top[`${prefix}Port`]) : 0 })
  return { https: entry('HTTPS'), http: entry('HTTP'),
    pac: on('ProxyAutoConfigEnable') || on('ProxyAutoDiscoveryEnable'),
    socks: on('SOCKSEnable'),
    // A proxy that asks for a user name: its password is in the keychain.
    auth: !!(top.HTTPSUser || top.HTTPUser) }
}

// `reg query <key>` prints `    Name    REG_TYPE    value` per value.
function regValues(text) {
  const values = {}
  for (const raw of String(text || '').split(/\r?\n/)) {
    const match = /^\s+(\S(?:.*?\S)?)\s{2,}(REG_[A-Z_]+)\s{2,}(.*?)\s*$/.exec(raw) || /^\s+(\S(?:.*?\S)?)\s{2,}(REG_[A-Z_]+)\s*$/.exec(raw)
    if (match) values[match[1]] = { type: match[2], value: match[3] ?? '' }
  }
  return values
}

// Windows keeps the user's languages as one REG_MULTI_SZ, items joined by `\0`.
function parseWindowsLanguages(text) {
  const entry = regValues(text).Languages
  if (!entry || entry.type !== 'REG_MULTI_SZ') return []
  return entry.value.split('\\0').map(item => item.trim()).filter(item => /^[A-Za-z0-9_-]{1,40}$/.test(item))
}

// `host:port`, `[v6]:port` or a URL; a missing or odd port reads as 0.
function hostPort(text) {
  const value = String(text || '').trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/.*$/, '')
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(value)
  if (!match) return { host: '', port: 0 }
  return { host: match[1], port: match[2] ? Number(match[2]) : 0 }
}

// Internet Settings: ProxyEnable turns the manual proxy on; ProxyServer is
// either one `host:port` for every protocol or `http=…;https=…;socks=…`;
// AutoConfigURL is a PAC address. Same shape as parseSystemProxy; Windows
// keeps no proxy user name here. Returns null when nothing could be read.
function parseWindowsProxy(text) {
  const values = regValues(text)
  if (!Object.keys(values).length) return null
  const enabled = /^0x0*1$/i.test(values.ProxyEnable?.value || '')
  const server = values.ProxyServer?.value || ''
  const perProtocol = {}
  if (server.includes('=')) {
    for (const part of server.split(';')) {
      const at = part.indexOf('=')
      if (at > 0) perProtocol[part.slice(0, at).trim().toLowerCase()] = hostPort(part.slice(at + 1))
    }
  } else if (server.trim()) {
    perProtocol.http = perProtocol.https = hostPort(server)
  }
  const entry = name => ({ enabled: enabled && !!perProtocol[name]?.host, host: perProtocol[name]?.host || '', port: perProtocol[name]?.port || 0 })
  return { https: entry('https'), http: entry('http'),
    pac: !!(values.AutoConfigURL?.value || '').trim(),
    socks: enabled && !!perProtocol.socks?.host,
    auth: false }
}

let cached = null

function readFacts(spawn, platform) {
  if (platform === 'win32') {
    return { languages: parseWindowsLanguages(run(REG(), ['query', WIN_LANGUAGE_KEY, '/v', 'Languages'], spawn)),
      system: parseWindowsProxy(run(REG(), ['query', WIN_PROXY_KEY], spawn)) }
  }
  return { languages: parseLanguages(run(DEFAULTS, ['read', '-g', 'AppleLanguages'], spawn)),
    system: parseSystemProxy(run(SCUTIL, ['--proxy'], spawn)) }
}

// { languages: [...], system: {...} | null }. Only macOS and Windows are read.
function readSystemFacts({ spawn = spawnSync, platform = process.platform, now = Date.now, fresh = false, maxAgeMs = CACHE_MS } = {}) {
  if (platform !== 'darwin' && platform !== 'win32') return { languages: [], system: null }
  const custom = spawn !== spawnSync
  if (!custom && !fresh && cached && now() - cached.at < maxAgeMs) return cached.facts
  const facts = readFacts(spawn, platform)
  if (!custom) cached = { at: now(), facts }
  return facts
}

module.exports = { readSystemFacts, parseLanguages, parseSystemProxy, parseWindowsLanguages, parseWindowsProxy }
