# Profiles and operating systems

## Fast and DevTools targets
| Target | Args | Notes |
|---|---|---|
| **Linux Patchright (V2, WSLg)** | `"browser_target":"linux","browser_backend":"patchright","browser_profile":"default"` | Default on this WSL workstation (`MCP_BROWSER_DEFAULT_TARGET=linux` in `owner/gui.env`). Stealth Patchright driving real Chrome (`channel: "chrome"`, hardware GPU, `--disable-blink-features=AutomationControlled`, `viewport: null`) with **behavioral humanization enabled by default** (`humanize: true`, curved Bezier mouse trajectories, realistic typing cadence, notched scrolling, `humanPreset: "default"\|"careful"`), sharing `$XDG_STATE_HOME/mcp-dev-bridge/cloakbrowser/profiles/<name>` with Linux CloakBrowser (unlimited concurrent Patchright profiles; full `watch`/`health`/`devtools` support). |
| **Linux CloakBrowser (V2, WSLg)** | `"browser_target":"linux","browser_backend":"cloakbrowser","browser_profile":"x-main"` | Stealth Chromium sharing `$XDG_STATE_HOME/mcp-dev-bridge/cloakbrowser/profiles/<name>` with Linux Patchright, with humanized input and optional per-profile `proxy`/`geoip`. Free license allows 1 concurrent profile; pass `browser_profile` explicitly. `devtools` attaches after `fast` starts the profile. |
| **Linux Chrome (WSLg)** | `"browser_target":"linux","browser_backend":"chrome","browser_profile":"work"` | Stock Google Chrome with auto-created persistent profiles under `$XDG_STATE_HOME/mcp-dev-bridge/chrome-profiles` and no concurrent session limit. |
| **Linux Blood Browser** | `"browser_target":"linux","browser_backend":"bloodbrowser","browser_profile":"default"` | Experimental, headless and Linux only. Auto-created profiles have their own storage. See [Blood Browser](#blood-browser). |
| **Linux External CDP (V1, headless server)** | `"browser_target":"linux","browser_backend":"cloakbrowser"` (omit `browser_profile`) | Used when `browser-fast.json` has `version: 1` (`cdpPort: 9222`, e.g. headless ARM server). Never pass `browser_profile` on V1. |
| **Windows Patchright / CloakBrowser / Chrome** | `"browser_target":"windows","browser_backend":"patchright"\|"cloakbrowser"\|"chrome","browser_profile":"<name>"` | Native Windows Chrome (via Patchright or dedicated Chrome) or `win32-x64` CloakBrowser reaching Windows localhost/GPU directly, with native Windows `scope:"tabs"`, `health`, and `watch`. Windows `patchright` and `cloakbrowser` share `%LOCALAPPDATA%\mcp-dev-bridge\cloakbrowser\profiles\<name>` so the same profile swaps cleanly between both via `wh-browser swap --windows <profile> <patchright\|cloakbrowser>` (fails closed without `--swap` if already open in the other backend). |

Keep the same target, backend and profile on every call. Daily selects a
paired browser through Browse. For login, MFA or human verification, pause
and let the user complete the prompt in the visible browser.

### Blood Browser

[Blood Browser](https://bloodbrowser.context.dev/) is a separate headless engine, not Chromium.
Fast starts `~/.local/bin/blood-browser`, or the path in `BLOOD_BROWSER_BIN`, and
needs no `browser-fast.json` entry. Each tab is its own process, so close tabs you
no longer need.

```bash
wh-browser open --backend bloodbrowser https://example.com
```

- It is pre-alpha and its TLS code is unaudited. Use it for public pages and test
  data, never for sign-ins or secrets.
- Layout can differ from Chrome, so do visual checks in Patchright. Audio and
  video do not play, and sites that block automation will block it.
- If a page is blank or incomplete, retry it in Patchright before calling the site broken.
- `inspect` with `vitals` runs but can return empty metrics. Measure in Patchright.
- It has no window of its own. `wh-browser view` shows the tab live in a Chrome window
  and passes clicks and typing to it. Fast keeps running while that window is open.
- Some page scripts do nothing here that work in Chrome. If an action has no effect,
  repeat the task in Patchright.
- Humanized input, proxies, `swap`, `handoff` and Windows are
  not supported.
- Profiles live under `$XDG_STATE_HOME/mcp-dev-bridge/bloodbrowser/profiles`.

### Swap a profile between Patchright and CloakBrowser (Linux or Windows)

Use the **same explicit profile name** in both browsers on the same OS.
Patchright defaults to `default` and CloakBrowser to `x-main`; stock Chrome
uses separate storage. Persistent cookies survive round-trip swaps on the same
OS (note: on Linux, keep `/usr/bin/google-chrome` on the same major version as
CloakBrowser for best compatibility). Session cookies and site-specific logins
may still expire or require verification.

**Swapping closes the current browser and all its tabs for that profile.**
Check for other users or agents and unsaved work first. If the profile is in
use and interruption is unclear, ask before switching. Treat
`LINUX_PROFILE_BACKEND_CONFLICT` or `WINDOWS_PROFILE_BACKEND_CONFLICT` as a
reason to check ownership, never as permission to force a swap.

```bash
# Swap on Windows
wh-browser open --windows --backend patchright work https://example.com
wh-browser swap --windows work cloakbrowser https://example.com
wh-browser swap --windows work patchright https://example.com

# Swap on Linux
wh-browser open --backend patchright work https://example.com
wh-browser swap --linux work cloakbrowser https://example.com
wh-browser swap --linux work patchright https://example.com
```

After each switch, use the new backend with the same target and profile. Get
fresh tab IDs and page references before acting:

```bash
wh-browser fast observe '{"browser_target":"windows","browser_backend":"patchright","browser_profile":"work","scope":"tabs"}'
```

### Handoff a logged-in session across OSes (Linux ↔ Windows)

Linux and Windows use incompatible Chromium cookie encryption (`os_crypt` vs.
Windows DPAPI), so raw profile folders cannot be shared across OSes. Instead,
use `wh-browser handoff` to transfer decrypted cookies, open-tab `localStorage`,
URLs, and `.cloakbrowser-seed` over CDP so the destination OS re-encrypts them
natively:

```bash
# Continue a Linux profile in Windows (works even if the Linux profile is stopped)
wh-browser handoff work windows --backend patchright --url https://example.com

# Continue a Windows profile back in Linux
wh-browser handoff work linux --backend patchright --url https://example.com
```

Add `--close-source` to close the source window after export (done automatically
when handing off `cloakbrowser → cloakbrowser` to release the 1-session seat),
and `--swap` if the destination OS profile is currently open in the other
backend. After handoff, obtain fresh tab IDs on the destination target before
acting.

## Use a browser on another machine

WH Browser can run on any Linux machine you reach over SSH, which moves the
browser's memory and CPU use there. Install WH Browser on that machine, then
run the same commands through SSH. Send JSON on stdin to avoid quoting:

```bash
ssh HOST .local/bin/wh-browser status
echo '{"scope":"tabs"}' | ssh HOST .local/bin/wh-browser fast observe -
```

- Profiles, logins, tabs and tab IDs belong to the machine that runs the
  browser. Keep one task on one machine, and do not open the same account's
  profile on both.
- Settings come from that machine's `browser-fast.json`, so its default browser
  and profiles can differ. Check them before opening anything.
- The window appears on that machine. For a login or human verification, use a
  browser the user can see.
- If another tool or skill manages a browser there, use that tool's commands.
