# Report

## What works

A normal OpenClaw plugin replaces the bundled browser with Firefox. No OpenClaw file is patched.

- **Agent tool:** same `browser` tool name, parameters and result formats. Start/stop, tabs, navigate, snapshot with refs,
  click, type, select, hover, scroll, drag, wait, evaluate, batch, screenshot, PDF, upload, download, dialogs, cookies.
- **CLI:** the `openclaw browser` subcommands, plus `openclaw browser install`.
- **Control UI panel:** tab list per conversation, live view, screenshots, clicking and typing, take control and release.
- **Browsers:** Camoufox and unmodified Mozilla Firefox, each driven directly. No camofox-browser server.
- **Profiles:** separate, persistent, logins survive restarts, crashes and a killed Gateway. No leftover processes.
- **Security:** `browser.ssrfPolicy` enforced on every connection.

## What doesn't

- On both browsers: attaching to a running Chrome, Chrome cookie import, `requestLogin`, `judge`, browser dashboards, sandbox
  and node browsers, emulating device/timezone/locale, muting tabs. Each answers "not supported on Firefox".
- Camoufox only: PDFs are page images. Stock Firefox only: no dark/light emulation.
- Firefox does not list failed resource loads (404s) in `console`; use `requests`.
- Stock Firefox's control port has no password. It is loopback only and refuses a second client (tested). Camoufox uses
  a pipe and has no port.
- Tabs opened by a sub-agent stay open until the 2-hour idle cleanup, see hook 1 below.

## How to try it

```sh
openclaw plugins install clawhub:@z27mohammed/openclaw-camofox-plugin --force --accept-capabilities
openclaw config set plugins.entries.browser.enabled false
openclaw browser install camoufox
openclaw gateway restart
openclaw browser start && openclaw browser doctor --deep
```

## Core hooks we are missing

Nothing here blocks normal use. Each is a place where OpenClaw 2026.12.23 loads the bundled browser by name, so a
replacement cannot take part.

| # | Where | What happens | Smallest fix to propose |
| - | ----- | ------------ | ----------------------- |
| 1 | `src/browser-lifecycle-cleanup.ts`, `cleanupBrowserSessionsForLifecycleEnd` | Closing tabs when a sub-agent or cron run ends imports the bundled plugin's `closeTrackedBrowserTabsForSessions`, and returns early when `plugins.entries.browser.enabled` is `false`. We close tabs on the `session_end` hook, which does not fire for every run. | Emit a plugin hook (for example `browser_sessions_end` with the session keys) before the early return |
| 2 | `src/commands/doctor-browser.ts`, `collectBrowserReadinessFindings` | `openclaw doctor` loads `browser-doctor.js` from the bundled plugin only. Our checks are in `openclaw browser doctor`. | Resolve the file from the plugin that owns the `browser` tool |
| 3 | `src/plugin-sdk/browser-bridge.ts`, used by `src/agents/sandbox/browser*.ts` | The sandbox browser is always the bundled Chromium bridge. Sandboxed sessions get a clear refusal from us. | Let a plugin register the sandbox bridge |
| 4 | `src/worker/browser-runtime.ts` | Cloud workers load `createAttachedBrowserToolRuntime` from the bundled plugin. | Same as 3 |
| 5 | Control UI dashboards | The widget is addressed as `browser:dashboard`, tied to plugin id `browser`. | Look the widget up by capability instead of id |
| 6 | Control UI and CLI types | `transport` only knows `cdp`, `chrome-mcp` and `extension`, so we report `cdp`. | Allow a plugin-defined label |

## Decisions

**Direct Playwright, no camofox-browser server.** The same 37 probes ran against both browsers in headless Linux:

| playwright-core | Camoufox 152.0.4-beta.30 | Stock Firefox 162.0 |
| --------------- | ------------------------ | ------------------- |
| **1.62.1** (pinned) | Everything needed works. No native PDF. | Everything needed works. No dark/light emulation, `dblclick` or HTML drag. |
| 1.66.1 | Broken: snapshots, clicks, uploads, screenshots time out | Works |

- One pinned version drives both, and one less server has to be run, secured and updated.
- Camoufox is controlled over a pipe. Stock Firefox uses WebDriver BiDi (`channel: "moz-firefox"`), so it is the
  real Mozilla build, not Playwright's patched one.
- `camoufox-js` 0.14.0 supports Playwright below 1.63 and Camoufox up to beta.31. The pins move together.
- For double click and HTML drag on stock Firefox, the plugin sends the missing DOM events itself.

**The tool and CLI layer is the bundled one, unmodified.** `scripts/vendor.mjs` copies about 50 MIT files from OpenClaw and
a test compares our schema with the installed release. Only the engine underneath is new. From the old mod, the image PDF
is reused; the HTTP adapter and patches are not needed any more.

**Public SDK only.** OpenClaw ships 207 SDK subpaths without types that its docs call private-local. The vendored files
used eight of them; the vendor script points those at small local versions. A test fails if a private one is imported.

**SSRF by proxy, not by checking URLs.** Playwright only sees some requests, and only after DNS. A loopback proxy with a
random password sees every connection, resolves the name once, checks it with OpenClaw's own policy code and dials that
address. This also makes hostnames usable in strict mode, where the bundled browser only accepts IP addresses.

**Fingerprint kept per profile.** `camoufox-js` runs in a short-lived child process, because it can exit the process it runs
in. Its default add-on download is switched off, and its window size is released because it made resizing hang.

**Launch time does not count against a request.** The first launch builds a fingerprint and can take over a minute on a busy
VPS, which made the first `open` time out. Launching has its own limit, so the request clock starts after it.

**Tools are deferred, for us and for the bundled browser.** OpenClaw 2026.12 lists `browser` in the prompt's tool directory
and the model reaches it through `dispatch_action`. Neither plugin opts out, and the agent test goes through the same path.

**Cookies are saved by the plugin too.** Firefox forgets session cookies on exit, so logins would be lost on every restart.

## Tested

All on headless Debian 12 in a container, with its own config, port and profile. No production OpenClaw was touched.

| Check | OpenClaw 2026.12.23 (latest) | 2026.12.18 (minimum) |
| ----- | ---------------------------- | -------------------- |
| Unit tests | 15 of 15 | 15 of 15 |
| Every browser route, Camoufox and Firefox | 65 of 65 | 65 of 65 (in CI) |
| Install, `config validate`, `openclaw doctor` | pass | pass |
| Agent run on Camoufox | pass, 21 model turns | pass, 21 model turns |
| Agent run on Firefox | pass, 21 model turns | pass, 21 model turns |
| CLI, panel calls, takeover, plugin reload | pass | pass |
| Still logged in after restart and after `kill -9`, no process left | pass | pass |
| No password, cookie or token in the Gateway log | pass | pass |
| README steps with the real pinned downloads of both browsers | pass | not run |
| Update, switch back to bundled, switch again, uninstall | pass | pass |

**CI:** the first [GitHub run](https://github.com/z27mohammed/openclaw-camofox-plugin/actions/runs/52821723600) passed on OpenClaw
2026.12.18, 2026.12.23 and `latest`, with both browsers.

**The agent run** goes through the normal agent loop and `browser` tool: log in to a local site, fill and send a form,
upload, download, two named tabs, screenshot, a blocked private address and an unsupported action.

**Control UI, by hand in Chromium:** opened the Browser panel, started Camoufox, went to the login page, pressed
**Take control**, typed the login in the live view and ended up signed in.

**SSRF (both browsers):** a private server counts its hits and must stay at zero. Covered: direct navigation, redirects, images,
scripts, styles, frames, fetch, workers, beacons, WebSockets, popups, IPv6, cloud metadata addresses, `file:` URLs, and
tightening the policy while a page is open.

**No telemetry:** over the whole route suite, neither browser contacted any host the tests did not ask for.

**Compared with the bundled browser on Chromium 156:** 31 tool calls on the same pages (`test/e2e/compare.mjs`). Every
call succeeds or fails the same way and returns the same fields. The text is identical for most calls. What differs:

- compact snapshots have no indentation, and links show `/form` where Chromium shows `form`
- Firefox does not put failed resource loads in `console`
- the `aria` snapshot format uses `e1` refs instead of `ax1` and lists fewer wrapper nodes
- timeouts are worded differently

**Problems found by these runs and fixed:** the first `open` timing out while Camoufox launches, redirects reported as
interruptions, logins lost after a hard kill, and other plugins getting too little time to stop on reload.

**The test server reset once** while two test runs were going in the container. The kernel logged no reason, so the test load
cannot be ruled out. Runs afterwards went one at a time with half the CPU and memory, without a repeat.

**Seen once, not fixed:** one `openclaw plugins reload` with Firefox open failed because OpenClaw needed more than its own
5 second limit to unload the plugin's files on an overloaded server. Our cleanup had already finished. It then needs a
Gateway restart. Ten reloads in a row afterwards worked, and so did the repeated full run.

## Not tested

- macOS and Windows with a real browser. Only the unit tests ran on Windows.
- A real language model. The agent runs use OpenClaw's real agent loop with a scripted model, so they repeat exactly.
- Bot-check results against real sites, and Camoufox on arm64.

## Release

Published on ClawHub: https://clawhub.ai/z27mohammed/plugins/openclaw-camofox-plugin. Its security scan of 0.1.0 was clean, and a
clean OpenClaw 2026.12.23 installed it from there with files identical to the tested package. 0.1.1 only corrects the
install command in the README. Nothing is on npm.

The code is on `main`: https://github.com/z27mohammed/openclaw-camofox-plugin. The repo was renamed from
`openclaw-camofox-engine`. The old mod is still in the history at `16a2ded`.
