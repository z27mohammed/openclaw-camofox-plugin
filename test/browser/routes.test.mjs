// Every browser route against a real browser. Runs once per browser:
//   CAMOUFOX_BIN=/path/camoufox-bin FIREFOX_BIN=/path/firefox npm run test:browser
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const state = fs.mkdtempSync(path.join(os.tmpdir(), "ocfx-"));
process.env.OPENCLAW_STATE_DIR = state;
process.env.OPENCLAW_CONFIG_PATH = path.join(state, "openclaw.json");
fs.writeFileSync(process.env.OPENCLAW_CONFIG_PATH, "{}");

const { setRuntimeConfigSnapshot } = await import("openclaw/plugin-sdk/runtime-config-snapshot");
const { dispatch, stopRuntime, startRuntime, browserFor } = await import("../../dist/firefox/runtime.js");
const { resolveConfig, findProfile } = await import("../../dist/firefox/config.js");
const { PolicyProxy } = await import("../../dist/firefox/policy-proxy.js");
const { findBrowserPids } = await import("../../dist/firefox/processes.js");
const { DEFAULT_UPLOAD_DIR } = await import("../../dist/bundled/browser/paths.js");
const { startPrivateServer, startSite } = await import("../site.mjs");

const contacted = new Set();
const connect = PolicyProxy.prototype.connect;
PolicyProxy.prototype.connect = function (host, port) {
  contacted.add(host);
  return connect.call(this, host, port);
};

const BROWSERS = { camoufox: process.env.CAMOUFOX_BIN, firefox: process.env.FIREFOX_BIN };

for (const [kind, executablePath] of Object.entries(BROWSERS)) {
  describe(kind, { skip: !executablePath && `set ${kind.toUpperCase()}_BIN`, timeout: 900_000 }, () => {
    let site, secret;
    const profileName = `test-${kind}`;
    const setConfig = (browser = {}) =>
      setRuntimeConfigSnapshot({
        browser: {
          defaultProfile: profileName,
          profiles: { [profileName]: { cdpPort: 18999 }, second: { cdpPort: 19000 } },
          ssrfPolicy: { allowedHostnames: ["127.0.0.1"] },
          ...browser,
        },
        plugins: { entries: { "openclaw-camofox-plugin": { config: { browser: kind, executablePath } } } },
      });
    const call = async (method, route, input = {}, extra = {}) => {
      const url = new URL(route, "http://x");
      const query = { ...Object.fromEntries(url.searchParams), ...(method === "GET" ? input : {}) };
      return await dispatch({ method, path: url.pathname, query, ...(method === "GET" ? {} : { body: input }), timeoutMs: 100_000, ...extra });
    };
    const ok = async (...args) => {
      const { status, body } = await call(...args);
      assert.equal(status, 200, `${args[0]} ${args[1]} -> ${status} ${JSON.stringify(body)}`);
      return body;
    };
    const snap = async (query = {}) => await ok("GET", "/snapshot", query);
    const ref = (snapshot, pattern) => {
      const line = snapshot.split("\n").find((entry) => pattern.test(entry));
      assert.ok(line, `no line matches ${pattern} in:\n${snapshot}`);
      return /\[ref=([^\]]+)\]/.exec(line)[1];
    };
    const goto = async (route) => {
      await ok("POST", "/navigate", { url: `${site.url}${route}` });
      return (await snap()).snapshot;
    };
    const text = async (selector) => (await ok("GET", "/text", selector ? { selector } : {})).text;

    before(async () => {
      site = await startSite();
      secret = await startPrivateServer();
      site.close = site.close.bind(site);
      // The evil pages point at the private server.
      await site.close();
      site = await startSite({ privateUrl: secret.url });
      setConfig();
      startRuntime();
    });
    after(async () => {
      await stopRuntime();
      await site.close();
      await secret.close();
    });

    test("status before start, start, status after start", async () => {
      assert.equal((await ok("GET", "/")).running, false);
      assert.deepEqual(await ok("GET", "/tabs"), { running: false, tabs: [] });
      await ok("POST", "/start");
      const status = await ok("GET", "/");
      assert.equal(status.running, true);
      assert.equal(status.engine, kind);
      assert.ok(status.pid > 0);
      assert.deepEqual((await ok("GET", "/tabs")).tabs, []); // the blank start page is not shown
    });

    test("doctor passes, with a live snapshot", async () => {
      const report = await ok("GET", "/doctor?deep=true");
      assert.equal(report.ok, true, JSON.stringify(report.checks));
    });

    test("open, list, label, focus and close tabs", async () => {
      const first = await ok("POST", "/tabs/open", { url: `${site.url}/`, label: "home" });
      assert.equal(first.title, "Home");
      assert.equal(first.suggestedTargetId, "home");
      const second = await ok("POST", "/tabs/open", { url: `${site.url}/form` });
      let { tabs } = await ok("GET", "/tabs");
      assert.deepEqual(tabs.map((tab) => tab.title), ["Home", "Form"]);
      await ok("POST", "/tabs/focus", { targetId: "home" });
      assert.match((await snap()).url, /\/$/);
      assert.equal((await snap({ targetId: second.tabId })).url, `${site.url}/form`);
      await ok("DELETE", `/tabs/${second.targetId}`);
      await ok("DELETE", "/tabs/home");
      ({ tabs } = await ok("GET", "/tabs"));
      assert.deepEqual(tabs, []);
      assert.equal((await ok("GET", "/")).running, true); // closing the last tab keeps the browser
      assert.equal((await call("POST", "/tabs/focus", { targetId: "home" })).status, 404);
    });

    test("snapshot: refs, efficient, selector, frame, urls, aria nodes, [new] marks, limits", async () => {
      const home = await goto("/");
      assert.match(home, /heading "Test site"/);
      const efficient = await snap({ mode: "efficient" });
      assert.match(efficient.snapshot, /button "Count" \[ref=/);
      assert.doesNotMatch(efficient.snapshot, /plain paragraph/);
      assert.ok(efficient.stats.interactive >= 4);
      assert.match((await snap({ selector: "h1" })).snapshot, /Test site/);
      assert.doesNotMatch((await snap({ selector: "h1" })).snapshot, /Form/);
      assert.match((await snap({ urls: "1" })).snapshot, /Links:\n1\. Form -> http/);
      const aria = await snap({ format: "aria" });
      assert.ok(aria.nodes.some((node) => node.role === "link" && node.name === "Form" && node.ref));
      assert.equal((await snap({ limit: 2 })).truncated, true);
      await snap();
      await ok("POST", "/act", { kind: "evaluate", fn: "() => { const b = document.createElement('button'); b.textContent = 'Late'; document.body.append(b); }" });
      const later = await snap();
      assert.match(later.snapshot, /button "Late" .*\[new\]/);
      assert.equal(later.newElements, 1);
      await goto("/frames");
      assert.match((await snap({ frame: "iframe" })).snapshot, /Frame button/);
    });

    test("click, double click, hover, coordinates, unknown refs", async () => {
      let page = await goto("/");
      await ok("POST", "/act", { kind: "click", ref: ref(page, /button "Count"/) });
      assert.match(await text("#count"), /Clicked 1/);
      await ok("POST", "/act", { kind: "click", ref: ref(page, /button "Double"/), doubleClick: true });
      assert.match(await text(), /Doubled/);
      await ok("POST", "/act", { kind: "hover", ref: ref(page, /Hover me/) });
      assert.match(await text("#hover"), /Hovered/);
      const { result: box } = await ok("POST", "/act", { kind: "evaluate", fn: "() => { const r = document.querySelector('#count').getBoundingClientRect(); return { x: r.x + 5, y: r.y + 5 }; }" });
      await ok("POST", "/act", { kind: "clickCoords", ...box });
      assert.match(await text("#count"), /Clicked 2/);
      const missing = await call("POST", "/act", { kind: "click", ref: "e9999" });
      assert.match(missing.body.error, /Unknown ref "e9999"\. Run a new snapshot/);
      await goto("/form");
      const stale = await call("POST", "/act", { kind: "click", ref: ref(page, /button "Count"/) });
      assert.ok(stale.status >= 400 || !page.includes("Count"));
    });

    test("click inside an iframe", async () => {
      const page = await goto("/frames");
      await ok("POST", "/act", { kind: "click", ref: ref(page, /button "Frame button"/) });
      assert.match((await snap()).snapshot, /Frame clicked/);
    });

    test("fill a form: type, fill, select, checkbox, press; password is redacted", async () => {
      const page = await goto("/form");
      await ok("POST", "/act", { kind: "type", ref: ref(page, /textbox "Name"/), text: "Ada" });
      await ok("POST", "/act", {
        kind: "fill",
        fields: [
          { ref: ref(page, /textbox "Email"/), type: "text", value: "ada@example.test" },
          { ref: ref(page, /checkbox "Agree"/), type: "checkbox", value: true },
          { ref: ref(page, /textbox "Password"/), type: "text", value: "hunter2-secret" },
        ],
      });
      await ok("POST", "/act", { kind: "select", ref: ref(page, /combobox "Color"/), values: ["green"] });
      const filled = (await snap()).snapshot;
      assert.doesNotMatch(filled, /hunter2/);
      assert.match(filled, /ada@example\.test/);
      await ok("POST", "/act", { kind: "click", ref: ref(filled, /button "Send"/) });
      assert.match(await text(), /Thanks Ada/);
      assert.deepEqual(site.submissions.at(-1), { name: "Ada", email: "ada@example.test", password: "hunter2-secret", color: "green", agree: "yes" });
    });

    test("type slowly with submit, and keyboard press", async () => {
      const page = await goto("/form");
      await ok("POST", "/act", { kind: "type", ref: ref(page, /textbox "Name"/), text: "Bo", slowly: true });
      await ok("POST", "/act", { kind: "press", key: "Control+a" });
      await ok("POST", "/act", { kind: "press", key: "x" });
      await ok("POST", "/act", { kind: "type", ref: ref(page, /textbox "Email"/), text: "b@b.test", submit: true });
      assert.equal(site.submissions.at(-1).name, "x");
    });

    test("scroll, drag, resize, wait, evaluate, batch", async () => {
      let page = await goto("/long");
      await ok("POST", "/act", { kind: "scrollIntoView", ref: ref(page, /button "End"/) });
      assert.ok((await ok("POST", "/act", { kind: "evaluate", fn: "() => scrollY" })).result > 1000);
      page = await goto("/drag");
      await ok("POST", "/act", { kind: "drag", startRef: ref(page, /Source/), endRef: ref(page, /Target/) });
      assert.match(await text("#b"), /Dropped/);
      await ok("POST", "/act", { kind: "resize", width: 900, height: 600 });
      assert.deepEqual((await ok("POST", "/act", { kind: "evaluate", fn: "[innerWidth, innerHeight]" })).result, [900, 600]);
      await ok("POST", "/act", { kind: "evaluate", fn: "() => { setTimeout(() => document.body.append('later text'), 500); }" });
      await ok("POST", "/act", { kind: "wait", text: "later text" });
      await ok("POST", "/act", { kind: "wait", fn: "() => document.title === 'Drag'" });
      await ok("POST", "/act", { kind: "wait", url: "**/drag" });
      const timeout = await call("POST", "/act", { kind: "wait", text: "never", timeoutMs: 700 });
      assert.ok(timeout.status >= 400);
      await goto("/");
      assert.equal((await ok("POST", "/act", { kind: "evaluate", fn: "window.pageGlobal" })).result, "from-page");
      page = (await snap()).snapshot;
      const elementText = await ok("POST", "/act", { kind: "evaluate", fn: "(el) => el.tagName", ref: ref(page, /button "Count"/) });
      assert.equal(elementText.result, "BUTTON");
      const batch = await ok("POST", "/act", {
        kind: "batch",
        actions: [
          { kind: "click", ref: ref(page, /button "Count"/) },
          { kind: "click", ref: ref(page, /link "Form"/) },
          { kind: "press", key: "Tab" },
        ],
      });
      assert.equal(batch.results[0].ok, true);
      assert.equal(batch.aborted?.reason, "navigation");
      assert.equal(batch.aborted.skipped, 1);
    });

    test("evaluate works under a strict CSP and can be disabled", async () => {
      await goto("/csp");
      assert.equal((await ok("POST", "/act", { kind: "evaluate", fn: "() => document.title" })).result, "CSP");
      setConfig({ evaluateEnabled: false });
      const denied = await call("POST", "/act", { kind: "evaluate", fn: "1" });
      assert.equal(denied.status, 403);
      assert.equal(denied.body.code, "ACT_EVALUATE_DISABLED");
      assert.equal((await call("POST", "/act", { kind: "batch", actions: [{ kind: "wait", fn: "1" }] })).status, 403);
      setConfig();
    });

    test("screenshots: viewport, full page, element, labels, jpeg", async () => {
      const page = await goto("/form");
      const plain = await ok("POST", "/screenshot", {});
      assert.ok(fs.statSync(plain.path).size > 500);
      assert.ok(plain.viewport.width > 0);
      const full = await ok("POST", "/screenshot", { fullPage: true, type: "jpeg" });
      assert.equal(fs.readFileSync(full.path).readUInt16BE(0), 0xffd8);
      assert.ok((await ok("POST", "/screenshot", { ref: ref(page, /button "Send"/) })).path);
      const labelled = await ok("POST", "/screenshot", { labels: true });
      assert.ok(labelled.labelsCount >= 5);
      assert.ok(labelled.annotations.every((entry) => entry.box.width > 0));
      assert.ok((await snap({ labels: "1" })).imagePath);
      assert.doesNotMatch((await snap()).snapshot, /openclaw-annotations/);
    });

    test("pdf", async () => {
      await goto("/");
      const pdf = await ok("POST", "/pdf");
      assert.equal(fs.readFileSync(pdf.path).subarray(0, 5).toString(), "%PDF-");
      assert.equal(Boolean(pdf.note), kind === "camoufox");
    });

    test("upload through the input, the chooser, and an armed chooser", async () => {
      fs.mkdirSync(DEFAULT_UPLOAD_DIR, { recursive: true });
      const file = path.join(DEFAULT_UPLOAD_DIR, "cv.txt");
      fs.writeFileSync(file, "my cv");
      let page = await goto("/files");
      await ok("POST", "/hooks/file-chooser", { paths: [file], inputRef: ref(page, /Pick file/) });
      await ok("POST", "/act", { kind: "wait", text: "Uploaded cv.txt (5 bytes)" });
      page = await goto("/files");
      await ok("POST", "/hooks/file-chooser", { paths: [file], ref: ref(page, /button "Choose"/) });
      await ok("POST", "/act", { kind: "wait", text: "Uploaded cv.txt" });
      page = await goto("/files");
      await ok("POST", "/hooks/file-chooser", { paths: [file] });
      await ok("POST", "/act", { kind: "click", ref: ref(page, /button "Choose"/) });
      await ok("POST", "/act", { kind: "wait", text: "Uploaded cv.txt" });
      assert.equal(site.uploads.length, 3);
      const outside = await call("POST", "/hooks/file-chooser", { paths: ["/etc/passwd"], inputRef: "e1" });
      assert.equal(outside.status, 400);
    });

    test("download by ref, wait for download, download from a click", async () => {
      let page = await goto("/files");
      const saved = await ok("POST", "/download", { ref: ref(page, /link "Get report"/), path: "report-copy.txt" });
      assert.equal(fs.readFileSync(saved.download.path, "utf8"), "quarterly numbers\n");
      assert.equal(saved.download.suggestedFilename, "report.txt");
      const waiting = ok("POST", "/wait/download", {});
      await delay(300);
      await call("POST", "/act", { kind: "evaluate", fn: "() => { setTimeout(() => document.querySelector('a').click(), 0); }" });
      assert.match((await waiting).download.path, /report(\(\d\))?\.txt$/);
      page = await goto("/files");
      const clicked = await ok("POST", "/act", { kind: "click", ref: ref(page, /link "Get report"/) });
      assert.match(clicked.downloads?.[0].suggestedFilename, /^report(\(\d\))?\.txt$/);
      const escape = await call("POST", "/download", { ref: ref((await snap()).snapshot, /Get report/), path: "../../evil.txt" });
      assert.equal(escape.status, 400);
    });

    test("dialogs: blocked action, answer by id, armed answer", async () => {
      let page = await goto("/dialogs");
      const blocked = await ok("POST", "/act", { kind: "click", ref: ref(page, /button "Confirm"/) });
      assert.equal(blocked.blockedByDialog, true);
      const [pending] = blocked.browserState.dialogs.pending;
      assert.equal(pending.message, "Sure?");
      assert.equal((await snap()).blockedByDialog, true);
      await ok("POST", "/hooks/dialog", { accept: true, dialogId: pending.id });
      await ok("POST", "/act", { kind: "wait", text: "confirm true" });
      page = (await snap()).snapshot;
      await ok("POST", "/hooks/dialog", { accept: true, promptText: "Grace" });
      await ok("POST", "/act", { kind: "click", ref: ref(page, /button "Prompt"/) });
      await ok("POST", "/act", { kind: "wait", text: "prompt Grace" });
    });

    test("console, errors, requests, response body, text", async () => {
      await goto("/error");
      await delay(500);
      assert.match(JSON.stringify((await ok("GET", "/console", { level: "warning" })).messages), /warned/);
      assert.match(JSON.stringify((await ok("GET", "/errors")).errors), /page exploded/);
      assert.ok((await ok("GET", "/requests", { filter: "/error" })).requests.some((entry) => entry.status === 200));
      const body = ok("POST", "/response/body", { url: "**/form" });
      await delay(200);
      await goto("/form");
      assert.match((await body).response.body, /<form/);
      await goto("/");
      assert.match(await text(), /Welcome to the plain paragraph/);
    });

    test("cookies, storage, headers, offline, colour scheme", async () => {
      await goto("/");
      await ok("POST", "/cookies/set", { cookie: { name: "flavour", value: "oat", url: site.url } });
      assert.ok((await ok("GET", "/cookies")).cookies.some((cookie) => cookie.name === "flavour" && cookie.value === "oat"));
      await ok("POST", "/cookies/clear");
      assert.deepEqual((await ok("GET", "/cookies")).cookies, []);
      await ok("POST", "/storage/local/set", { key: "theme", value: "dark" });
      assert.deepEqual((await ok("GET", "/storage/local")).values, { theme: "dark" });
      await ok("POST", "/set/headers", { headers: { "x-team": "blue" } });
      await ok("POST", "/navigate", { url: `${site.url}/echo-headers` });
      assert.match(await text(), /"x-team": ?"blue"/);
      await ok("POST", "/set/headers", { headers: {} });
      await ok("POST", "/set/offline", { offline: true });
      // A new URL: Firefox may show visited pages from its cache while offline.
      const offline = await call("POST", "/navigate", { url: `${site.url}/form?never-visited` });
      await ok("POST", "/set/offline", { offline: false });
      assert.ok(offline.status >= 400, JSON.stringify(offline.body));
      await goto("/form?never-visited");
      const media = await call("POST", "/set/media", { colorScheme: "dark" });
      if (media.status === 200) {
        await goto("/scheme");
        assert.equal(await text("#s"), "dark");
        await ok("POST", "/set/media", { colorScheme: "none" });
      } else {
        assert.equal(media.status, 501);
      }
    });

    test("HTTP Basic credentials work, or say they are not supported", async () => {
      const set = await call("POST", "/set/credentials", { username: "ada", password: "pw" });
      if (set.status === 200) {
        await ok("POST", "/navigate", { url: `${site.url}/basic` });
        assert.match(await text(), /Basic ok/);
        await ok("POST", "/set/credentials", { clear: true });
      } else {
        assert.equal(set.status, 501);
        assert.match(set.body.error, /not supported on Firefox/);
      }
    });

    test("what Firefox cannot do says so", async () => {
      for (const [method, route, body] of [
        ["POST", "/set/timezone", { timezoneId: "Europe/Rome" }],
        ["POST", "/set/locale", { locale: "it-IT" }],
        ["POST", "/set/device", { name: "iPhone 15" }],
        ["POST", "/tabs/mute", { targetId: "t1", muted: true }],
        ["POST", "/profiles/import", {}],
        ["POST", "/download", { currentDocument: true, expectedUrl: "x" }],
      ]) {
        const result = await call(method, route, body);
        assert.equal(result.status, 501, route);
        assert.match(result.body.error, /not supported on Firefox/);
        assert.equal(result.body.code, "BROWSER_CAPABILITY_UNSUPPORTED");
      }
    });

    // --- ssrf ---

    test("ssrf: direct navigation, odd schemes and redirects", async () => {
      for (const url of [secret.url, "http://localhost:1/", "http://169.254.169.254/latest/meta-data/", "http://[::1]/"]) {
        const result = await call("POST", "/navigate", { url });
        assert.equal(result.status, 400, url);
        assert.equal(result.body.reason, "navigation_blocked");
      }
      for (const url of ["file:///etc/passwd", "about:config", "view-source:http://x/", "javascript:alert(1)", "data:text/html,x", "chrome://browser/content/"]) {
        assert.equal((await call("POST", "/navigate", { url })).status, 400, url);
        assert.equal((await call("POST", "/tabs/open", { url })).status, 400, url);
      }
      const redirect = await call("POST", "/navigate", { url: `${site.url}/redirect-private` });
      assert.equal(redirect.status, 400, JSON.stringify(redirect.body));
      assert.equal(redirect.body.reason, "navigation_blocked");
      // Repeated, because Playwright's BiDi client reports a redirect as an interruption now and then.
      for (let i = 0; i < 10; i += 1) {
        assert.equal((await ok("POST", "/navigate", { url: `${site.url}/redirect-ok` })).url, `${site.url}/`);
      }
      assert.deepEqual(secret.hits, []);
      const gone = await startSite();
      await gone.close();
      const refused = await call("POST", "/navigate", { url: gone.url });
      assert.equal(refused.status, 502);
      assert.match(refused.body.error, /Could not connect to 127\.0\.0\.1:\d+ \(ECONNREFUSED\)/);
    });

    test("ssrf: images, scripts, styles, frames, fetch, workers, beacons and WebSockets", async () => {
      await ok("POST", "/navigate", { url: `${site.url}/evil/subresources` });
      await delay(3_000);
      const page = await snap();
      assert.doesNotMatch(page.snapshot, /PRIVATE SECRET/);
      assert.deepEqual(secret.hits, []);
    });

    test("ssrf: popups and links that redirect", async () => {
      let page = await goto("/evil/popup");
      await call("POST", "/act", { kind: "click", ref: ref(page, /button "Pop"/) });
      await delay(1_500);
      for (const tab of (await ok("GET", "/tabs")).tabs) {
        const seen = await call("GET", "/text", { targetId: tab.targetId });
        assert.doesNotMatch(JSON.stringify(seen.body), /PRIVATE SECRET/);
      }
      page = await goto("/evil/link");
      const click = await call("POST", "/act", { kind: "click", ref: ref(page, /Innocent/) });
      assert.equal(click.status, 400, JSON.stringify(click.body));
      assert.equal(click.body.reason, "navigation_blocked");
      assert.deepEqual(secret.hits, []);
    });

    test("ssrf: tightening the policy hides a page that is already open", async () => {
      await goto("/");
      setConfig({ ssrfPolicy: {} });
      assert.equal((await call("GET", "/snapshot")).status, 400);
      assert.equal((await call("GET", "/text")).status, 400);
      assert.equal((await call("POST", "/screenshot")).status, 400);
      assert.equal((await ok("GET", "/tabs")).tabs.at(-1).url, "");
      setConfig();
    });

    // --- lifecycle ---

    test("popups become tabs", async () => {
      const page = await goto("/");
      await ok("POST", "/act", { kind: "click", ref: ref(page, /link "Open popup"/) });
      await delay(1_000);
      const { tabs } = await ok("GET", "/tabs");
      const popup = tabs.find((tab) => tab.title === "Popup");
      assert.ok(popup, JSON.stringify(tabs));
      await ok("DELETE", `/tabs/${popup.targetId}`);
    });

    test("operator control blocks the agent until released", async () => {
      const abort = new AbortController();
      const requester = { connId: "panel", signal: abort.signal, isCurrent: () => true };
      await goto("/");
      const taken = await ok("POST", "/control", {}, { requester });
      assert.deepEqual(taken, { available: true, controlled: true, byYou: true });
      const agent = await call("POST", "/navigate", { url: `${site.url}/form` });
      assert.equal(agent.status, 409);
      await snap(); // looking is still allowed
      const typed = await ok("POST", "/operator/input?operatorInput=true", { inputs: [{ kind: "press", key: "Tab" }] }, { requester });
      assert.equal(typed.sent, 1);
      abort.abort(); // the panel disconnects
      await goto("/form");
    });

    test("profiles do not share cookies", async () => {
      await goto("/");
      await ok("POST", "/cookies/set", { cookie: { name: "only", value: "first", url: site.url } });
      await ok("POST", "/tabs/open?profile=second", { url: `${site.url}/` });
      assert.deepEqual((await ok("GET", "/cookies?profile=second")).cookies, []);
      await ok("POST", "/stop?profile=second");
    });

    test("a login survives stop and start", async () => {
      const page = await goto("/login");
      await ok("POST", "/act", { kind: "type", ref: ref(page, /textbox "User"/), text: "ada" });
      await ok("POST", "/act", { kind: "type", ref: ref(page, /textbox "Pass"/), text: "lovelace", submit: true });
      assert.match(await text(), /Signed in as ada/);
      await ok("POST", "/stop");
      const { userDataDir } = await ok("GET", "/");
      assert.deepEqual(await findBrowserPids(userDataDir), []);
      await ok("POST", "/navigate", { url: `${site.url}/account` });
      assert.match(await text(), /Signed in as ada/);
    });

    test("a slow launch does not use up the request's time", async () => {
      await ok("POST", "/stop");
      const browser = browserFor(findProfile(resolveConfig()));
      const launch = browser.launch;
      browser.launch = async function (headless) {
        await delay(9_000);
        await launch.call(this, headless);
      };
      const opened = await call("POST", "/tabs/open", { url: `${site.url}/` }, { timeoutMs: 8_000 });
      delete browser.launch;
      assert.equal(opened.status, 200, JSON.stringify(opened.body));
    });

    test("a crash is recovered: same tab id, still logged in, no leftover process", async () => {
      await goto("/account");
      await delay(2_500); // cookies are saved shortly after a page load
      const [before] = (await ok("GET", "/tabs")).tabs;
      const { userDataDir, pid } = await ok("GET", "/");
      process.kill(pid, "SIGKILL");
      for (let i = 0; i < 50 && (await ok("GET", "/")).running; i += 1) await delay(100);
      assert.equal((await ok("GET", "/")).running, false);
      const page = await snap({ targetId: before.targetId });
      assert.match(page.snapshot, /Signed in as ada/);
      assert.equal((await findBrowserPids(userDataDir)).length, 1);
    });

    test("stock Firefox's control port refuses a second client", { skip: kind !== "firefox" }, async () => {
      await ok("POST", "/start");
      const { userDataDir } = await ok("GET", "/");
      const { ws_host: host, ws_port: port } = JSON.parse(fs.readFileSync(path.join(userDataDir, "WebDriverBiDiServer.json"), "utf8"));
      assert.equal(host, "127.0.0.1");
      const socket = new WebSocket(`ws://${host}:${port}/session`);
      await new Promise((resolve, reject) => {
        socket.onopen = resolve;
        socket.onerror = () => reject(new Error("no connection"));
      });
      const send = (id, method, params) =>
        new Promise((resolve) => {
          socket.onmessage = ({ data }) => resolve(JSON.parse(data));
          socket.send(JSON.stringify({ id, method, params }));
        });
      const session = await send(1, "session.new", { capabilities: {} });
      const cookies = await send(2, "storage.getCookies", {});
      const tree = await send(3, "browsingContext.getTree", {});
      socket.close();
      for (const reply of [session, cookies, tree]) assert.equal(reply.type, "error", JSON.stringify(reply));
    });

    test("the browser contacts nobody on its own", async () => {
      await delay(5_000);
      const strangers = [...contacted].filter((host) => !/^[\d.:[\]]+$|^localhost$/.test(host));
      assert.deepEqual(strangers, []);
    });

    test("private files are private", async () => {
      if (process.platform === "win32") return;
      const browser = browserFor(findProfile(resolveConfig()));
      assert.equal(fs.statSync(browser.userDataDir).mode & 0o077, 0);
      assert.equal(fs.statSync(path.join(browser.userDataDir, "openclaw-cookies.json")).mode & 0o077, 0);
    });

    test("stopping the plugin leaves no process behind", async () => {
      const { userDataDir } = await ok("GET", "/");
      await stopRuntime();
      assert.deepEqual(await findBrowserPids(userDataDir), []);
      startRuntime();
    });
  });
}
