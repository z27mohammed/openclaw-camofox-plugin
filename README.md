# openclaw-camofox-plugin

Runs OpenClaw's `browser` tool, `openclaw browser` CLI and Control UI Browser panel on
[Camoufox](https://camoufox.com) or stock Firefox instead of Chrome. Nothing in OpenClaw is patched: it is a normal
plugin that takes the place of the bundled one.

> Unofficial community plugin. Not affiliated with OpenClaw, Camoufox or Mozilla.

Needs OpenClaw **2026.12.18** or newer. Tested with 2026.12.18 and 2026.12.23 on headless Linux.

## Setup

```sh
openclaw plugins install clawhub:@z27mohammed/openclaw-camofox-plugin --force --accept-capabilities
openclaw config set plugins.entries.browser.enabled false   # turn the bundled browser off
openclaw browser install camoufox                           # 663 MB; shows the source and asks first
openclaw gateway restart
```

To install from a checkout instead, run `npm ci --ignore-scripts --legacy-peer-deps && npm pack` and use
`npm-pack:./openclaw-camofox-plugin-0.1.1.tgz` in the first command.

That is the whole configuration. Check it with `openclaw browser start` and then `openclaw browser doctor --deep`.

`--accept-capabilities` agrees to what the plugin declares (the `browser` tool). Leave it out to be asked. If you set
`plugins.allow`, add `openclaw-camofox-plugin` to it.

### Stock Firefox

```json5
{
  plugins: {
    entries: {
      browser: { enabled: false },
      "openclaw-camofox-plugin": {
        config: {
          browser: "firefox", // default: "camoufox"
          // executablePath: "/opt/firefox/firefox",
          // profiles: { work: { browser: "camoufox" } },
        },
      },
    },
  },
}
```

An installed Firefox is found automatically, except Snap Firefox, which cannot use the plugin's profile directory.
`openclaw browser install firefox` fetches a pinned build on Linux.

### VPS

```sh
# Ubuntu 24.04 / Debian 13; on older releases drop the "t64" suffixes
sudo apt install -y unzip xz-utils libgtk-3-0t64 libasound2t64 libdbus-glib-1-2 libxt6t64
```

It runs headless by default, so no display is needed. Allow about 1 GB of memory for the browser with a few tabs open.
To sign in to a site, open the Control UI's Browser panel, choose **Take control**, sign in, and release. The login
stays in the profile across restarts.

On Ubuntu 23.10 and newer, AppArmor stops programs outside packaged paths from creating user namespaces, which
weakens Firefox's own sandbox. An AppArmor profile for the browser path restores it.

## What carries over

Existing prompts and skills keep working: same tool name, parameters and result format. These settings are shared with
the bundled browser: `browser.enabled`, `defaultProfile`, `profiles` (names and `headless`), `headless`,
`evaluateEnabled`, `ssrfPolicy`, `snapshotDefaults`, `tabCleanup`.

Ignored, because they only mean something to Chrome: `executablePath`, `extraArgs`, `noSandbox`, `cdpUrl`, `cdpPort`,
`extensionRelay`.

## Limits

These answer "not supported on Firefox" instead of doing something else:

- Attaching to your running Chrome (`user` and `chrome` profiles, `cdpUrl`), the Chrome extension, Chrome cookie import
- `requestLogin` (use the panel), `judge`, browser dashboards, sandbox browsers, browser nodes
- `emulate` with `device`, `timezoneId` or `locale`; tab muting; granting camera or microphone access

And these differ:

- Failed resource loads (404s) are not in `console`. Use `requests`.
- PDFs from Camoufox are page images, so their text cannot be selected. Stock Firefox prints real PDFs.
- Meeting plugins that join calls through the browser tool need Chrome.
- Camoufox builds its fingerprint once per profile and keeps it. `openclaw browser reset-profile` makes a new one.

## Security

- All browser traffic passes a loopback proxy inside the Gateway that enforces `browser.ssrfPolicy` on every
  connection: pages, redirects, popups, subresources, workers and WebSockets. DNS is resolved once and the checked
  address is the one used. Private addresses are blocked unless you allow them:

  ```json5
  { browser: { ssrfPolicy: { allowedHostnames: ["intranet.example"] } } }
  ```

- The proxy needs a random password. Camoufox is controlled over a pipe, with no port. Stock Firefox is controlled over
  a random loopback port that has no password of its own; it refuses a second client while the Gateway is connected.
  On a machine with untrusted local users, use Camoufox.
- A copy of the cookies is kept in the profile directory so logins survive a restart or crash. Files there are readable
  only by you.
- No telemetry. Browsers are downloaded only by `openclaw browser install`, from a pinned URL with a fixed SHA-256.

## Switch back to the bundled browser

```sh
openclaw plugins disable openclaw-camofox-plugin
openclaw plugins enable browser
openclaw gateway restart
```

Your `browser.*` settings still apply. To remove everything, run `openclaw plugins uninstall openclaw-camofox-plugin`
and delete `~/.openclaw/browser-firefox` (profiles, logins and downloaded browsers).

## Moving from the old mod (openclaw-camofox-engine)

1. Undo the patches: `python3 apply.py --revert` in the old mod's folder, with the Gateway stopped. If you updated
   OpenClaw since, the patches are already gone.
2. In `openclaw.json`, remove `engine: "camofox"` and `cdpUrl` from each entry in `browser.profiles`. Give extra
   profiles a `cdpPort` (any free number; OpenClaw requires the field and this plugin ignores it).
3. Follow [Setup](#setup), then stop and remove the `camofox` service and the camofox-browser plugin. This plugin drives
   the browser directly.

Logins do not move over. Sign in again through the panel.

## Development

```sh
npm ci --ignore-scripts --legacy-peer-deps && npm run build
npm test
CAMOUFOX_BIN=... FIREFOX_BIN=... npm run test:browser
npm pack && CAMOUFOX_BIN=... FIREFOX_BIN=... npm run test:e2e -- ./openclaw-camofox-plugin-*.tgz
```

`src/bundled` holds unmodified files from OpenClaw's browser plugin; `scripts/vendor.mjs` updates them. `src/firefox` is
the engine. Design decisions and open points are in [REPORT.md](REPORT.md).

## License

MIT. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
