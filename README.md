# WH Browser

WH Browser lets a shell, an MCP client and WebHarness work with the same browser
from Linux or WSL. A Fast client can wait for a page change while another client
works in the same tab. The wait returns a small JSON result without a screenshot
or a page snapshot.

Use the CLI directly or connect an agent over MCP. WebHarness is optional.
The launcher runs on Linux or WSL. Windows browser targets are selected from WSL.

| Tier | Choose it for | What it connects to |
| --- | --- | --- |
| **Fast** | Page discovery, interaction, health checks and waits | Managed Linux Patchright, CloakBrowser or Blood Browser, or a configured Chrome or CloakBrowser target |
| **DevTools** | Network, console and performance diagnostics | Chrome DevTools MCP |
| **Daily** | Tasks that need a signed-in everyday browser | A desktop browser paired with the separate Browse extension and relay |

## Install

Use Bash, Node.js 24 or newer and npm. Run these commands from the checkout.
Fast and DevTools share runtime code and each has its own lockfile.

```bash
npm --prefix providers/browser-fast ci --ignore-scripts
npm --prefix providers/browser ci --ignore-scripts
scripts/install.sh
export PATH="$HOME/.local/bin:$PATH"
wh-browser status
wh-browser fast tools
```

The installer links `wh-browser` and `agent-browser` into `~/.local/bin` and
initializes missing settings. Keep the checkout in place. For an existing
installation, read [Upgrading](#upgrading) before replacing the links.

For a fresh managed Linux browser, run `scripts/setup-cloakbrowser.sh`. It
downloads the browser and may install system packages. A visible browser
requires a graphical session such as WSLg. Daily requires a separate
`browse` installation and a paired browser. Check pairing with `wh-browser status`.

## First session

This example uses the managed Linux browser. The first command only lists
existing tabs. The second opens a page and returns its `active_tab` ID.

```bash
wh-browser fast observe '{"scope":"tabs","include_urls":false}'
wh-browser open https://example.com
```

Replace `TAB` below with the returned ID. The watch reads the first heading
as soon as it is visible.

```bash
wh-browser fast inspect '{"tab":"TAB","kind":"health"}'
wh-browser fast watch '{"tab":"TAB","selector":"h1","state":"visible","extract_text":true,"timeout_ms":10000}'
wh-browser fast observe '{"tab":"TAB","scope":"compact"}'
```

A successful watch looks like this.

```json
{"tab":"TAB","matched":true,"timed_out":false,"data":"Example Domain","truncated":false}
```

Use `wh-browser fast schema execute` for the action list. To navigate a tab
you own, pass its ID and an ordered list of actions.

```bash
wh-browser fast execute '{"tab":"TAB","actions":[{"op":"navigate","url":"https://example.com/"}],"final_state":"compact"}'
```

Inspect the outcome and individual steps before retrying a failed batch.
An earlier step may already have changed the page. Pass `-` in place of the
JSON argument to read from standard input.

## Sharing a Fast session

- **Discover** with `observe` and `scope:"tabs"`. It returns tab metadata and
  `capabilities.watch` and `capabilities.health` without starting a browser,
  activating a tab or claiming it. An empty list can mean the selected runtime
  is not running. A stalled page can have an empty title and unknown focus.
- **Check readiness** with `inspect` and `kind:"health"`. Read `result.ready`
  and `result.authGate`. Pause for the user on `LOGIN_REQUIRED` or
  `HUMAN_CHECK_REQUIRED`. These are hints. Verify the application state separately.
- **Wait** with `watch`. Multiple clients can wait on one tab while writes
  are serialized. An observation and a later action are separate requests.
  Use a tab you own and confirm the page after navigation or a stale ID.
- **Cancel** by ending the CLI request or cancelling the MCP call. This releases
  its observer. Other clients can keep working. Active requests postpone daemon
  idle shutdown, which defaults to 30 minutes.

| Watch input | Behavior |
| --- | --- |
| `selector` | First CSS match. States are `attached` (default), `visible`, `hidden` and `detached`. |
| `text` | Literal substring of rendered document text. Streaming updates are coalesced. |
| `url` | Literal substring of the main frame URL. Follows navigation. |
| `extract_attr` or `extract_text:true` | Optional for attached or visible selectors. Check `data` and `truncated`. |
| `max_bytes` | UTF-8 extraction limit. Defaults to 4096 and accepts up to 16384. |
| `timeout_ms` | Defaults to 30000. Accepts 1 through 600000. Client deadlines may be shorter. |

Choose exactly one of `selector`, `text` and `url`. A timeout returns
`matched:false` and `timed_out:true` even when the command exits successfully.
A document change interrupts a DOM wait. Check the new page before rearming.

## Profiles and targets

```bash
wh-browser profile list
wh-browser profile add work
wh-browser open --backend patchright work https://example.com
wh-browser open --windows --backend patchright work https://example.com
wh-browser open --backend bloodbrowser https://example.com
wh-browser view                       # live window for the Blood Browser tab
wh-browser read https://example.com   # page text, without opening a tab when possible
wh-browser swap --linux work cloakbrowser https://example.com
wh-browser swap --windows work cloakbrowser https://example.com
wh-browser handoff work windows --backend patchright --url https://example.com
wh-browser fast observe '{"scope":"tabs","browser_target":"windows","browser_backend":"patchright","browser_profile":"work"}'
```

Choose an unused name when adding a profile. Linux `patchright` (default)
and `chrome` auto-create named persistent profiles on demand with no concurrent
session cap; Patchright applies stealth launch flags and behavioral
humanization (`humanize: true`, `humanPreset: "default" | "careful"`) by
default. On both Linux and Windows, `patchright` and `cloakbrowser` share the
same named profile directory (`$XDG_STATE_HOME/mcp-dev-bridge/cloakbrowser/profiles/<name>`
on Linux; `%LOCALAPPDATA%\mcp-dev-bridge\cloakbrowser\profiles\<name>` on
Windows), so one profile can swap cleanly between both with
`wh-browser swap [--linux|--windows] <profile> <patchright|cloakbrowser>`
without losing cookies or storage (launching a second backend on an already-open
profile without `--swap` fails closed). To continue a logged-in session across
OSes (Linux ↔ Windows, where Chromium uses incompatible OS cookie encryption),
use `wh-browser handoff <profile> <windows|linux> [--backend patchright|cloakbrowser]`,
which transfers decrypted cookies, open-tab `localStorage`, URLs, and seed over
CDP so the destination OS re-encrypts them natively. Keep the same target,
backend and profile across clients. The [sample config](config/browser-fast.example.json)
shows the managed Linux defaults.

| Location | Purpose |
| --- | --- |
| `~/.config/mcp-dev-bridge/browser-fast.json` | Targets, profiles and defaults |
| `$XDG_STATE_HOME/mcp-dev-bridge/cloakbrowser/profiles` | Shared persistent Linux profiles for Patchright and CloakBrowser (default state root `~/.local/state`) |
| `$XDG_STATE_HOME/mcp-dev-bridge/bloodbrowser/profiles` | Persistent Blood Browser profiles, separate from the Chromium ones |
| `%LOCALAPPDATA%\mcp-dev-bridge\cloakbrowser\profiles` | Shared persistent Windows profiles for Patchright and CloakBrowser |
| `$XDG_RUNTIME_DIR/wh-browser/fast.sock` | Per-user Fast daemon shared by CLI and MCP clients |

Keep browser state and credentials private. Use the same OS user and runtime
directory for clients sharing a daemon. Set `WH_BROWSER_NODE` to an absolute
Node executable if a queue or service has a different search path.

## Connect an agent

For a client that supports stdio MCP, replace the example home directory with
your absolute path. For DevTools or Daily, change the final argument to
`devtools` or `daily`.

```json
{
  "mcpServers": {
    "browser-fast": {
      "command": "/home/USER/.local/bin/wh-browser",
      "args": ["mcp", "fast"]
    }
  }
}
```

### Agent skill

The bundled [WH Browser skill](skills/wh-browser/SKILL.md) documents tier
selection, tab ownership, bounded watches, and CLI usage for coding agents.
This repository holds the master copy. To add it on another machine with
[Skillshare](https://skillshare.runkids.cc), run:

```bash
skillshare install ham-zax/wh-browser/skills/wh-browser
skillshare sync
```

Without Skillshare, link `skills/wh-browser` into your agent's skills folder.

### WebHarness

From the WebHarness checkout, run `bin/webharness extension enable wh-browser`
for the personal profile. Deploy the updated configuration with `just deploy`
when it is safe to restart the bridge. Verify with `just status`. The Local
broker exposes `browser-fast`, `browser-devtools` and `browser-daily`.

The broker reserves three seconds of the remaining connector budget. For
example, a 60-second Fast watch under a 25-second budget returns
`budget_capped:true` and `effective_timeout_ms:22000`. Check `matched` separately.

For longer waits with authorized Dev access, use a dedicated Pueue group.
Check `pueue group` first. If absent, an operator can create it once with
`pueue group add -p 16 watch`. Use the same host, runtime directory and profile.

```bash
pueue add -g watch --escape --print-task-id -- \
  "$HOME/.local/bin/wh-browser" fast watch \
  '{"tab":"TAB","selector":"[data-state=complete]","timeout_ms":300000}'
```

Track the task ID with `dev/wait` using `pueue_task` or with `dev/push_watch`.
Read the result from the task log. Keep parked waits out of the `light` group.
Cancelling a notification does not cancel a queued task.

## Upgrading

1. Finish work in managed tabs. Stopping a daemon can close those tabs.
2. Before switching checkouts or updating a daemon protocol, use the old
   launcher to run `wh-browser all stop`. Daily owns its own relay.
3. Install the new checkout and refresh running MCP clients. Check
   `wh-browser status`, `wh-browser fast tools` and the tab inventory.

A daemon mismatch means the socket belongs to another checkout or protocol
version. Use the original installation to stop its daemon. Never delete a live
socket. Fast also protects the last tab against a normal tab-close action.
Use `wh-browser fast stop` only when the entire Fast session can end.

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

## Source and license

Extracted from WebHarness at `561601c5d2107189650f443ac9847ebec8b48281`.
See the [MIT license](LICENSE) and [Browser Harness attribution](providers/browser-fast/vendor/browser-harness/UPSTREAM.md).
