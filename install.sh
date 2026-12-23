#!/usr/bin/env bash
# The function is parsed in full before installation starts, including when piped.
sintbot_install() (
  set -eu
  version=1.5.19
  prefix="${SINTBOT_INSTALL_DIR:-$HOME/.local/share/sintbot}"
  fail() { printf 'SintBot: %s\n' "$*" >&2; exit 1; }
  dry=0 service=1
  for arg in "$@"; do
    case "$arg" in
      --dry-run) dry=1 ;;
      --no-service) service=0 ;;
      *) fail 'Usage: bash install.sh [--dry-run] [--no-service]' ;;
    esac
  done
  [ "$(uname -s)" = Darwin ] || fail 'macOS is required.'
  command -v node >/dev/null 2>&1 || fail 'Install Node.js 22 or newer first.'
  command -v npm >/dev/null 2>&1 || fail 'npm is required.'
  node -e 'if (+process.versions.node.split(".")[0] < 22) process.exit(1)' || fail 'Node.js 22 or newer is required.'
  case "$prefix" in /*) ;; *) fail 'SINTBOT_INSTALL_DIR must be an absolute path.' ;; esac
  [ "$prefix" != / ] || fail 'Choose an installation directory, not the filesystem root.'
  printf 'Installing SintBot %s to %s\n' "$version" "$prefix"
  [ "$dry" = 0 ] || { printf 'Preview only. No changes made.\n'; exit 0; }
  # A background service this installer registered earlier that runs from the
  # files about to be replaced is stopped first, and started again at the end.
  domain="gui/$(id -u)" job="$HOME/Library/LaunchAgents/com.sintbot.daemon.plist" stopped=0
  if [ -f "$job" ] && grep -q SINTBOT_TERMINAL_SERVICE "$job" && grep -qF "$prefix/lib/node_modules/sintbot/" "$job" &&
    launchctl print "$domain/com.sintbot.daemon" >/dev/null 2>&1; then
    printf 'Stopping the running SintBot to update it.\n'
    launchctl bootout "$domain/com.sintbot.daemon" 2>/dev/null || true
    stopped=1
  fi
  trap '[ "$stopped" = 0 ] || launchctl bootstrap "$domain" "$job" 2>/dev/null || true' EXIT
  npm install --registry=https://registry.npmjs.org --global --prefix "$prefix" \
    --omit=dev --ignore-scripts --no-audit --no-fund "sintbot@$version"
  node - "$prefix/lib/node_modules/sintbot" "$version" <<'NODE'
const path = require('node:path');
const root = process.argv[2];
const pkg = require(path.join(root, 'package.json'));
if (pkg.name !== 'sintbot' || pkg.version !== process.argv[3] || pkg.bin?.sintbot !== 'bin/sintbot-v2.js') {
  throw new Error('Installed package verification failed');
}
require(path.join(root, 'src/agent/privatecore.js'));
require(path.join(root, 'src/platform/feishu.js'));
NODE
  [ "$("$prefix/bin/sintbot" --version)" = "$version" ] || fail 'Executable verification failed.'
  printf '\nInstalled and verified SintBot %s.\n' "$version"
  if [ "$service" = 0 ]; then
    # The background service stopped above starts again on exit, now on this version.
    [ "$stopped" = 0 ] || { printf 'The background service starts again, now on %s.\n' "$version"; exit 0; }
    printf 'Start it in this window with:\n  "%s/bin/sintbot" start --ui\n' "$prefix"
    printf 'Or keep it running in the background with:\n  "%s/bin/sintbot" service install --open\n' "$prefix"
    exit 0
  fi
  # The background service: it starts now and whenever you log in, with the
  # local setup page until a chat platform is connected.
  if ! "$prefix/bin/sintbot" service install --open; then
    [ "$stopped" = 0 ] || { printf 'The background service that was running starts again.\n'; exit 1; }
    printf 'Run it in this window instead:\n  "%s/bin/sintbot" start --ui\n' "$prefix"
    exit 1
  fi
  stopped=0
  printf 'Guide: https://sintbot.com/guide/install/\n'
)
sintbot_install "$@"
