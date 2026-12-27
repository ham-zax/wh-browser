# Browser actions

## fast

### Find a tab and wait for a change

Check `wh-browser fast tools` once if the installed version is uncertain.
Use these calls on a task-owned or explicitly shared tab. Replace `TAB` with
its stable `tab_id` and keep any target and profile arguments consistent.

```bash
wh-browser fast observe '{"scope":"tabs"}'
wh-browser fast inspect '{"tab":"TAB","kind":"health"}'
wh-browser fast watch '{"tab":"TAB","selector":"[data-state=complete]","extract_attr":"data-state","timeout_ms":30000}'
```

- `scope:"tabs"` lists the provider's existing pages and `capabilities.watch` and
  `capabilities.health`. It skips snapshots, tab allocation and activation.
  An empty list means this provider sees no pages for that selection.
  `active_tab` can be null. Listing a tab grants no ownership.
- Health returns `result.url`, `title`, `ready` and `authGate`. Treat them as
  hints. Pause on `LOGIN_REQUIRED` or `HUMAN_CHECK_REQUIRED` for the user.
- Prefer one `watch` to repeated observations. Choose exactly one CSS
  `selector`, literal page `text` substring or `url` substring. Selector states
  are `attached` (default), `visible`, `hidden` and `detached`. The first match
  is used. For attached or visible elements request `extract_attr` or
  `extract_text:true` to receive `data` and `truncated`. The UTF-8 limit is
  `max_bytes` (default 4096, maximum 16384). Treat truncated data as incomplete.
- The wait defaults to 30000 ms (range 1–600000). Stay within the caller's
  timeout. A timeout returns `matched:false` and `timed_out:true`. URL waits
  follow navigation. For interrupted DOM waits, verify the tab and new page
  before rearming. Watches leave the tab available to other agents.
  Serialize writes and verify the result before repeating a consequential action.

- Through WebHarness Local, Fast caps a watch at the remaining connector
  budget minus 3 seconds. A shortened wait returns `budget_capped:true` and
  `effective_timeout_ms` even on an early match. Check `matched` separately.
  For a longer wait with authorized Dev access, use the same host, profile
  and runtime directory. Use a dedicated Pueue `watch` group with `dev/wait`
  or `dev/push_watch`, or a detached Dev job with an exit-file wait. Keep
  parked browser waits out of `light`. Check the watch JSON on completion.

### Interact with a page

For a new page, `wh-browser open <url>` does steps 1 and 2 in one call.

1. `wh-browser fast observe '{"scope":"compact"}'` → `active_tab`, `tabs` and a `snapshot`
   whose lines carry the refs.
   The first snapshot observation on a fresh managed CloakBrowser claims its blank launch tab. A later
   snapshot observation that omits `tab` reuses a blank tab untouched for 10 minutes, and otherwise opens a
   new tab. Pass your `tab` on every later call so one task keeps one tab.
2. Navigate that tab when it is blank or holds only your own earlier page:
   `execute '{"tab":"<active_tab>","actions":[{"op":"navigate","url":"https://…"}],"final_state":"compact"}'`
   → new `final_state.active_tab`. Use `tab_new` only when the observed tab holds a page you
   must not disturb, such as another agent's work.
3. `execute` with that `tab` and up to 64 `actions`. See **Action fields** below. Within the same daemon/MCP server session, `execute` and `inspect` inherit `browser_target`/`browser_backend`/`browser_profile` from the observed `tab` if omitted (explicit conflicting selectors fail closed). `target` and
   `destination` accept only a ref from the latest observe or `final_state`. Fail-fast, never
   retries.
   By default `final_state.changes` holds only the snapshot lines added (`+`) or removed (`-`)
   since that tab was last returned. An empty string means nothing on screen changed within
   about 300 ms, so use `watch` for slower updates. `offscreen_changed` means something did
   change elsewhere on the page. `tabs` and `memory` appear only when they changed. Refs on unchanged lines stay valid. A new page or a large change
   returns a full `final_state.snapshot` instead. To force one, set `"final_state":"interactive"`,
   for example when another agent also uses the tab.
4. Re-`observe` with `"tab"` when refs are stale. Use `inspect` on the same `"tab"` for `console`, `errors`, `network`, `eval`, `vitals`, or `screenshot`. `vitals` reloads the page, so unsaved input is lost and refs go stale. Finish with
   `{"op":"tab_close","tab":"<tab>"}` on each tab you own. The last remaining tab cannot
   close (`Cannot close the last Linux tab`); leave it blank.

## Action fields

Every action needs `op`. A wrong field name fails with `INVALID_ARGUMENT` naming the expected
field.

| op | fields |
|---|---|
| `navigate` | `url` |
| `click`, `hover`, `check`, `uncheck` | `target` |
| `fill`, `type` | `target`, `value` |
| `select` | `target`, `values` (exactly one string) |
| `press` | `key` |
| `drag` | `target`, `destination` |
| `scroll` | `delta_x`, `delta_y` (integers, at least one non-zero) |
| `wait` | exactly one of `text` or `milliseconds` |
| `upload` | `target`, `artifact` (approved artifact name; paths are rejected) |
| `tab_new` | optional `url` |
| `tab_switch`, `tab_close` | `tab` |
| `back`, `forward`, `reload`, `tab_list` | none |

## devtools
Standard Chrome DevTools MCP tools (`wh-browser devtools tools`). On V2 managed CloakBrowser, start the profile once via `wh-browser open` or `wh-browser fast observe` before calling `devtools` so `DevToolsActivePort` is live; on V1 external CDP (`9222`), `devtools` attaches directly. Flow: `new_page {url}` → `take_snapshot` (uids) → `click`/`fill`/`fill_form`, using `pageId` from `list_pages`. Diagnostics: `list_console_messages`, `list_network_requests` + `get_network_request`, `performance_start_trace`/`performance_stop_trace` + `performance_analyze_insight`, `lighthouse_audit`, `take_heapsnapshot`, `evaluate_script`, `emulate`. Write screenshots/traces/large output to `filePath` under the session scratchpad; images are not returned inline. `close_page` when done.

## daily

The user's own everyday browser. This tier starts no browser, creates no profile and
installs no automation: it drives the Chromium-family browser the user already uses daily,
with their real tabs, real sign-ins and real extensions. That is why it can reach a Google
account, a work mailbox or a paid dashboard that a fresh automated profile cannot.

Use it when the task needs a session the user already has. Use **fast** for managed browsing. A persistent Fast profile may already be signed in.

### Start the relay and find the tab

Run these in order as soon as you choose Daily, before asking for a browser or tab ID:

```bash
wh-browser daily tabs '{"action":"list"}'   # start or reuse the relay and list accessible tabs
wh-browser daily status                    # check relay, extension connection, and browser IDs
```

`status` only reports state. The tab list starts the relay on demand without opening a tab.
An empty list is normal while the extension connects or when there are no accessible tabs.

- If `connected` is false and `nextStep` says the browser is reconnecting, give it a few seconds and check `status` once more. If it remains disconnected, use `nextStep` to tell the user what action is needed.
- If the task needs an existing tab that was missing from the first list, list again once the browser is connected. If the tab is still absent, ask the user to lend it through the Browse extension, then list again to get its ID.

```bash
wh-browser daily tools                            # the browse tool list
wh-browser daily navigate '{"url":"https://…"}'   # returns {"tab": <id>, …}
wh-browser daily snapshot '{"tab":<id>}'          # refs for click/fill
wh-browser daily tabs '{"action":"close","tab":<id>}'
```

- Tabs are the handle: `navigate` without `tab` opens a background tab and returns its id. Pass that `tab` to every later call. Refs go stale after a page change, so snapshot again.
- `handoff` stops and waits for the user on login, 2FA, passkey, captcha or payment. Never solve a captcha and never retry-loop a blocked site.
- browse owns its relay and its idle lifecycle. `wh-browser daily stop` does nothing on purpose: other agents share that relay, so never kill it.
- This tier is visible to the page: the browser shows its debugging bar while attached. For stealth, anti-bot resistance or per-profile proxies, use **fast** with CloakBrowser instead.
- WebHarness publishes the same browser as the `browser-daily` MCP server. Non-OpenCode MCP clients get `execute`, `status` and `tabs`, where `execute` runs JavaScript that can call every browse tool.

### Daily pitfalls to avoid

- **`eval` page globals (`ReferenceError`):** `eval` runs in an isolated world by default (sees the DOM, not `window.*` globals such as `grecaptcha` or SPA state). Pass `"world":"main"` in the JSON payload when reading or calling page globals.
- **Empty `snapshot` on SPAs:** `snapshot` auto-scopes to `<main>` in compact mode. If it returns `(the page has nothing to show)`, retry with `"within":"body"` or `"mode":"aria"`.
- **`execute` code shape:** pass an async function body using the injected globals (`page`, `browse`, `snapshot`, `ref`, `state`), not a wrapper function like `async ({browse}) => ...`.

### Several browsers

One relay serves every browser that has the Browse extension, on this computer or another.
Each paired browser has its own key. Find browser IDs under `extension.browsers` in the
`status` output:

```json
"browsers": [
  {"id": "brave-desktop-hqoufco", "name": "Brave on DESKTOP-HQOUFCO", "default": true, "connected": true},
  {"id": "chrome-desktop-hqoufco", "name": "Chrome on DESKTOP-HQOUFCO", "default": false, "connected": true}
]
```

A call that opens a tab takes `browser` with an id or name from that list. Without it, the
tab opens in the default browser.

```bash
wh-browser daily navigate '{"url":"https://mail.google.com","browser":"chrome-desktop-hqoufco"}'
```

Pick the browser by where the needed session lives, not by habit. A tab belongs to the
browser that opened it: never pass a tab id to a different browser. Close the tabs you
opened in each browser.
