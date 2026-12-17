# WH Browser

Standalone CLI and MCP providers for Linux and WSL. Extracted from WebHarness at `561601c5d2107189650f443ac9847ebec8b48281`. WH Browser owns the three providers, CLI, shared daemon, profiles and setup. WebHarness is an optional client.

## Install dependencies

Use Node.js 24 or newer, npm, and Bash. From the repository root run

```bash
npm --prefix providers/browser-fast ci --ignore-scripts
npm --prefix providers/browser ci --ignore-scripts
```

Fast and DevTools share runtime code and each has its own lockfile. Daily
requires a separately installed and paired `browse` for live use. The tests
use a stand-in for Daily.

## Install for this user

Run `scripts/install.sh` after installing dependencies. It creates CLI links in
`~/.local/bin` and initializes missing settings without overwriting existing profiles.
For a fresh managed Linux browser, `scripts/setup-cloakbrowser.sh` installs
the runtime and may install operating system packages.

When migrating, finish browser work first. Run `wh-browser all stop` from the
previous installation before switching links. This closes managed sessions.
The socket check rejects a different checkout or an incompatible daemon protocol.

Run `bin/webharness extension enable wh-browser` from the WebHarness checkout
to connect the personal profile. Direct MCP clients use the absolute launcher
path and the arguments below. Refresh running clients after migration.

## Fast discovery and waits

Use `wh-browser fast tools` to check the available operations. List pages in
the selected provider before starting a new task. Replace `TAB` with a known
tab ID from the result.

```bash
wh-browser fast observe '{"scope":"tabs"}'
wh-browser fast inspect '{"tab":"TAB","kind":"health"}'
wh-browser fast watch '{"tab":"TAB","selector":"[data-ready]","extract_attr":"data-ready","timeout_ms":30000}'
```

Discovery returns tab metadata and `capabilities.watch` and `capabilities.health`.
It does not launch a browser or claim a tab. Fast can see its managed runtime,
configured external CDP and endpoints already used by this runner. A fresh
runner may have an empty inventory until the first ordinary observation.
Health reports document readiness and possible login or human-verification
prompts. Confirm application state separately.

A watch runs alongside serialized actions. Choose one CSS selector, literal
text substring or URL substring. Selector states are attached (default),
visible, hidden and detached. Attached and visible support one of `extract_attr`
or `extract_text:true` on the first matching element. Check `truncated` before
using `data`. The UTF-8 limit defaults to 4096 bytes and caps at 16384.
The wait defaults to 30000 ms and accepts 1–600000 ms. A timeout returns
`matched:false` and `timed_out:true`. URL watches follow navigation. Verify
the new document before rearming an interrupted DOM watch. Disconnecting a
client cancels its request. Active requests suspend daemon idle shutdown.

## Verify in isolation

This runs one test file at a time with temporary user state and excludes
user-installed commands from the search path except for the Node directory.
The Chromium fixture uses installed Google Chrome, Chromium or Playwright's
browser when available. Check the skipped count on hosts without a browser.

```bash
(
  set -eu
  bash tests/install.sh
  scratch=$(mktemp -d /tmp/wh-test.XXXXXXXX)
  trap 'rm -rf -- "$scratch"' EXIT
  mkdir -p "$scratch"/{home,run,tmp,state}
  env -i PATH="$(dirname "$(command -v node)"):/usr/bin:/bin" \
    LANG=C.UTF-8 USER="$USER" HOME="$scratch/home" XDG_RUNTIME_DIR="$scratch/run" \
    TMPDIR="$scratch/tmp" XDG_STATE_HOME="$scratch/state" \
    node --test --test-concurrency=1 providers/browser-fast/test/*.test.mjs \
      providers/browser/test/*.test.mjs lib/test/*.test.mjs
)
```

## Entry points

- `bin/wh-browser` accepts the existing CLI arguments, including `status` and `fast tools`.
- `bin/wh-browser mcp fast`, `bin/wh-browser mcp devtools`, and
  `bin/wh-browser mcp daily` serve MCP over standard input and output.

The launcher preserves existing config and profile locations under
`~/.config/mcp-dev-bridge` and `~/.local/state/mcp-dev-bridge`. It can read
WebHarness's rendered settings when present. A normal launch shares
`$XDG_RUNTIME_DIR/wh-browser/fast.sock` with the existing installation.
Keep the installed CLI and live MCP clients on the same checkout.
