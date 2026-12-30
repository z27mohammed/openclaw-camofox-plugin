---
name: browser-automation
description: Use when controlling web pages with the OpenClaw browser tool, especially multi-step flows, login checks, tab management, or recovery from stale refs/timeouts.
user-invocable: false
---

# Browser Automation

The `browser` tool drives Firefox (Camoufox or stock Firefox) on the Gateway host.

## Operating loop

1. **Look at what is open.** `action="tabs"` before opening anything; retries may have left tabs behind.
   `action="status"` or `action="doctor"` when the browser itself may be broken.
2. **Name your tabs.** Open important ones with `label`, then pass that label (or the returned
   `suggestedTargetId`) as `targetId` in every later call.
3. **Read before you click.**
   - To answer a question from a page: `action="text"`, optionally with `selector` and `maxChars`.
   - To act on a page: `action="snapshot"`. Add `query` to keep only lines with those words; refs stay on them.
   - `urls=true` when link text is ambiguous. `labels=true` when position on screen matters.
4. **Act narrowly.** `action="act"` with a ref from the latest snapshot of the same tab. Refs die when the
   tab navigates; `navigate` already returns fresh ones, so do not snapshot again after it.
   After a click that changes the page, snapshot before the next action.
5. **Do not wait blindly.** Prefer a snapshot. If you must wait, wait for `text`, `selector` or `url`.
6. **Report real blockers.** Check `action="requests"` and `action="errors"` before blaming the site.

## Recovery

- **Unknown or stale ref:** snapshot the same tab once and retry with the new ref. Do not loop.
- **Tab not found:** `action="tabs"`, then use a returned target. After a browser crash your tabs come back
  under the same ids, but unsaved form input is gone.
- **`blockedByDialog`:** answer with `action="dialog"`, `accept` and the `dialogId` from `browserState`.
- **"blocked by policy":** the address is private or not allowed. Tell the user; do not look for a way around it.
- **"not supported on Firefox":** use the alternative named in the error. Do not retry.
- **`user_has_control`:** the user is driving. Continue with other work until they release control.

## Sign-in

Never ask for a password or code in chat. If a page needs sign-in, 2FA or a captcha, ask the user to open the
Browser panel in the Control UI, take control, finish that step and release control. Then continue on the same
tab. Logins stay in the browser profile across restarts.

## Files

- Upload: pass the ref of the button that opens the file chooser and `paths` in one `action="upload"` call.
- Download: `action="download"` with the link's ref and a file name. Files started by a click are saved
  automatically and listed under `downloads`.
