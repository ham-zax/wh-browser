#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BROWSER_CONFIG_SETUP="$ROOT/scripts/setup-browser-fast-config.mjs"
BROWSER_CONFIG_TEMPLATE="$ROOT/config/browser-fast.example.json"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

test_browser_config_install_is_conservative_and_lock_free() {
  local root="$TMP/browser-config" installed_home="$TMP/browser-config/installed-home"
  local external_home="$TMP/browser-config/external-home" concurrent_home="$TMP/browser-config/concurrent-home"
  local installed="$installed_home/.config/mcp-dev-bridge/browser-fast.json"
  local external="$external_home/.config/mcp-dev-bridge/browser-fast.json"
  local concurrent="$concurrent_home/.config/mcp-dev-bridge/browser-fast.json"
  local pid1 pid2 rc1 rc2 leftovers
  mkdir -p "$root" "$(dirname "$installed")" "$(dirname "$external")" "$(dirname "$concurrent")"

  HOME="$installed_home" node "$BROWSER_CONFIG_SETUP" >/dev/null || return 1
  cmp -s "$BROWSER_CONFIG_TEMPLATE" "$installed" || return 1

  printf '%s\n' '{"version":1,"linux":{"browser":"cloakbrowser","cdpPort":43123}}' > "$external"
  cp "$external" "$root/external-before.json"
  HOME="$external_home" node "$BROWSER_CONFIG_SETUP" >/dev/null || return 1
  cmp -s "$root/external-before.json" "$external" || return 1

  HOME="$concurrent_home" node "$BROWSER_CONFIG_SETUP" >"$root/concurrent-1.log" 2>&1 &
  pid1=$!
  HOME="$concurrent_home" node "$BROWSER_CONFIG_SETUP" >"$root/concurrent-2.log" 2>&1 &
  pid2=$!
  wait "$pid1"; rc1=$?
  wait "$pid2"; rc2=$?
  [ "$rc1" -eq 0 ] || { cat "$root/concurrent-1.log" >&2; return 1; }
  [ "$rc2" -eq 0 ] || { cat "$root/concurrent-2.log" >&2; return 1; }
  cmp -s "$BROWSER_CONFIG_TEMPLATE" "$concurrent" || return 1
  leftovers="$(find "$(dirname "$concurrent")" -maxdepth 1 -type f -name '.browser-fast.json.tmp.*' -print -quit)"
  [ -z "$leftovers" ] || return 1
}

test_browser_config_install_is_conservative_and_lock_free
export HOME="$TMP/home"
"$ROOT/scripts/install.sh"
cmp "$BROWSER_CONFIG_TEMPLATE" "$HOME/.config/mcp-dev-bridge/browser-fast.json"
test "$(readlink "$HOME/.local/bin/wh-browser")" = "$ROOT/bin/wh-browser"
test "$(readlink "$HOME/.local/bin/agent-browser")" = "$ROOT/providers/browser-fast/agent-browser-cli.mjs"
"$HOME/.local/bin/agent-browser" --version
