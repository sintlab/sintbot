'use strict'

// Supported surfaces of the release host. These are facts passed to the core
// renderer, not an alternative implementation of core policy.
const GROUP_COMMANDS = Object.freeze(['/help', '/status', '/model', '/new', '/hud', '/issue', '/skip', '/stop'])
// The commands the Slack adapter turns back from the typed alias (`!resume`)
// and names that way in the service's own notices: the group commands and the
// resume command a held conversation answers.
const SLACK_COMMANDS = Object.freeze([...GROUP_COMMANDS, '/resume'])
const fs = require('node:fs')
const path = require('node:path')
const RUNTIME_ENTRY = path.join(__dirname, '..', 'bin', 'sintbot-v2.js')
const quoteShell = value => "'" + String(value).replace(/'/g, "'\\''") + "'"
// PowerShell doubles a single quote inside single quotes, and a quoted program
// path is only a string there until the call operator `&` runs it.
const quotePowerShell = value => "'" + String(value).replace(/'/g, "''") + "'"

// Claude Code on Windows runs shell commands in Git Bash when it finds one
// (the path it is told, or the bash beside a git on PATH, or the default
// install), otherwise in PowerShell.
function windowsGitBash(env = process.env, exists = fs.existsSync) {
  if (env.CLAUDE_CODE_GIT_BASH_PATH) return !!exists(env.CLAUDE_CODE_GIT_BASH_PATH)
  for (const dir of String(env.PATH ?? env.Path ?? '').split(';')) {
    if (!dir || !exists(path.win32.join(dir, 'git.exe'))) continue
    if (exists(path.win32.join(dir, '..', 'bin', 'bash.exe')) || exists(path.win32.join(dir, '..', '..', 'bin', 'bash.exe'))) return true
  }
  return [env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean)
    .some(root => exists(path.win32.join(root, 'Git', 'bin', 'bash.exe')))
}

// The shell an executor runs the agent's commands in: POSIX sh everywhere but
// Windows; there Codex uses PowerShell, and Claude Code Git Bash if present.
function agentShell(runner, { platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  if (platform !== 'win32') return 'posix'
  if (runner === 'codex') return 'powershell'
  return windowsGitBash(env, exists) ? 'posix' : 'powershell'
}

// The release entry as a command line for that shell (POSIX sh by default).
function runtimeCommand(entry = RUNTIME_ENTRY, node = process.execPath, { shell = 'posix' } = {}) {
  if (shell === 'powershell') return `& ${quotePowerShell(node)} ${quotePowerShell(entry)}`
  return `${quoteShell(node)} ${quoteShell(entry)}`
}
module.exports = { GROUP_COMMANDS, SLACK_COMMANDS, RUNTIME_ENTRY, runtimeCommand, agentShell }
