// Full run on a clean OpenClaw install: install the packed plugin, let the agent do the whole job through
// the normal browser tool, use the CLI and the Control UI's Gateway calls, restart, update, disable, switch
// back to the bundled browser, uninstall.
//   CAMOUFOX_BIN=... FIREFOX_BIN=... node test/e2e/run.mjs <plugin.tgz>
// Needs `openclaw` on PATH. Uses its own state directory, port and token.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startSite, startPrivateServer } from "../site.mjs";
import { startModel } from "./model.mjs";
import { GatewayClient } from "./gateway-client.mjs";

const tarball = path.resolve(process.argv[2]);
const TOKEN = "e2e-token";
const ID = "openclaw-camofox-plugin";
const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ocfx-e2e-")));
const configPath = path.join(state, "openclaw.json");
const port = await new Promise((resolve) => {
  const probe = net.createServer().listen(0, "127.0.0.1", () => {
    const free = probe.address().port;
    probe.close(() => resolve(free));
  });
});
const env = {
  ...process.env,
  HOME: state,
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: configPath,
  OPENCLAW_GATEWAY_PORT: String(port),
  OPENCLAW_GATEWAY_TOKEN: TOKEN,
  OPENCLAW_NO_AUTO_UPDATE: "1",
  NO_COLOR: "1",
};

const results = [];
let failed = false;
async function step(name, run) {
  const started = Date.now();
  try {
    const note = await run();
    results.push(`PASS ${name}${note ? ` (${note})` : ""}`);
  } catch (error) {
    failed = true;
    results.push(`FAIL ${name}: ${error.message}`);
  }
  console.log(`${results.at(-1)} [${((Date.now() - started) / 1000).toFixed(1)}s]`);
}

const cli = (args, options = {}) =>
  new Promise((resolve) => {
    const child = execFile(
      "openclaw",
      args,
      { env, timeout: options.timeout ?? 300_000, maxBuffer: 32 << 20 },
      (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, out: `${stdout}`, err: `${stderr}`, all: `${stdout}\n${stderr}` }),
    );
    child.stdin.end();
  });
const cliOk = async (args, options) => {
  const result = await cli(args, options);
  assert.equal(result.code, 0, `openclaw ${args.join(" ")} exited ${result.code}: ${result.all.slice(-1500)}`);
  return result;
};
const browserCli = (...args) => cliOk(["browser", ...args]);
const browserJson = async (...args) => {
  const { out } = await cliOk(["browser", "--json", ...args]);
  return JSON.parse(out.slice(out.search(/^[[{]/m)));
};

let gateway;
const logFile = path.join(state, "gateway.log");
async function startGateway() {
  await stopGateway(); // a failed step may have left one running
  const log = fs.openSync(logFile, "a");
  gateway = spawn("openclaw", ["gateway", "run", "--port", String(port), "--bind", "loopback"], {
    env,
    stdio: ["ignore", log, log],
    detached: true,
  });
  for (let i = 0; i < 800; i += 1) {
    if (await fetch(`http://127.0.0.1:${port}/readyz`).then((r) => r.ok, () => false)) return;
    assert.equal(gateway.exitCode, null, `gateway exited: ${fs.readFileSync(logFile, "utf8").slice(-1500)}`);
    await delay(500);
  }
  throw new Error("gateway did not become ready");
}
async function stopGateway(signal = "SIGTERM") {
  if (!gateway || gateway.exitCode !== null || gateway.signalCode) return;
  const exited = new Promise((resolve) => gateway.once("exit", resolve));
  process.kill(signal === "SIGKILL" ? -gateway.pid : gateway.pid, signal);
  await Promise.race([exited, delay(60_000).then(() => Promise.reject(new Error("gateway did not stop")))]);
}
function browserProcesses() {
  return fs
    .readdirSync("/proc")
    .filter((pid) => /^\d+$/.test(pid))
    .filter((pid) => {
      try {
        return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(path.join(state, "browser-firefox"));
      } catch {
        return false;
      }
    });
}
async function waitForNoBrowser(seconds) {
  for (let i = 0; i < seconds * 5; i += 1) {
    if (!browserProcesses().length) return;
    await delay(200);
  }
  throw new Error(`browser processes left: ${browserProcesses().join(", ")}`);
}

const site = await startSite();
const secret = await startPrivateServer();
const model = await startModel();
const writeConfig = (patch) => {
  const current = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, "utf8")) : {};
  fs.writeFileSync(configPath, JSON.stringify({ ...current, ...patch(current) }, null, 2), { mode: 0o600 });
};
writeConfig(() => ({
  gateway: { mode: "local", port, bind: "loopback", auth: { mode: "token", token: TOKEN } },
  tools: { profile: "full" },
  agents: { defaults: { model: { primary: "scripted/scripted" }, workspace: path.join(state, "workspace") } },
  models: {
    mode: "merge",
    providers: {
      scripted: {
        baseUrl: model.url,
        apiKey: "none",
        api: "openai-completions",
        models: [{ id: "scripted", name: "Scripted", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 8192 }],
      },
    },
  },
  browser: { ssrfPolicy: { allowedHostnames: ["127.0.0.1"] } },
}));

const ref = (text, pattern) => {
  const line = text.split("\n").find((entry) => pattern.test(entry) && entry.includes("[ref="));
  if (!line) throw new Error(`no ref for ${pattern} in: ${text.slice(0, 700)}`);
  return /\[ref=([^\]]+)\]/.exec(line)[1];
};
const expect = (text, pattern) => {
  if (!pattern.test(text)) throw new Error(`expected ${pattern} in: ${text.slice(0, 700)}`);
};
async function agent(session, steps) {
  model.run(steps);
  const { all, code } = await cli(["agent", "--agent", "main", "--session-key", `agent:main:${session}`, "--message", "Do the browser job.", "--json"], { timeout: 600_000 });
  const failure = model.transcript.find((entry) => entry.failed);
  assert.ok(!failure, `${failure?.failed}\ncalls: ${JSON.stringify(model.transcript.slice(-6)).slice(0, 2500)}`);
  assert.equal(code, 0, all.slice(-1500));
  assert.match(all, /AGENT FINISHED/, `${all.slice(-800)}\n${JSON.stringify(model.transcript.slice(-4)).slice(0, 1500)}`);
}

const browsers = { camoufox: process.env.CAMOUFOX_BIN, firefox: process.env.FIREFOX_BIN };
const uploadDir = path.join(process.env.OPENCLAW_TMP_DIR ?? "/tmp/openclaw", "uploads");

try {
  await step("install from the packed tarball", async () => {
    await cliOk(["plugins", "install", `npm-pack:${tarball}`, "--force", "--accept-capabilities"], { timeout: 900_000 });
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    return `config after install: ${JSON.stringify(config.plugins)}`;
  });
  await step("disable the bundled plugin (the only required setting)", async () => {
    await cliOk(["config", "set", "plugins.entries.browser.enabled", "false"]);
  });
  await step("config is valid and doctor is clean", async () => {
    await cliOk(["config", "validate"]);
    const { all } = await cli(["doctor", "--non-interactive"]);
    const about = all.split("\n").filter((line) => /browser|camofox|firefox/i.test(line));
    assert.ok(!about.some((line) => /error|warn|conflict|fail|missing|unavailable/i.test(line)), about.join("\n"));
    return about.length ? about.map((line) => line.trim()).join(" | ").slice(0, 300) : "no browser findings";
  });
  await step("without a browser installed, the error says what to run", async () => {
    await startGateway();
    const { all, code } = await cli(["browser", "start"]);
    assert.notEqual(code, 0);
    assert.match(all, /openclaw browser install camoufox/);
    const refused = await cli(["browser", "install", "camoufox"]);
    assert.notEqual(refused.code, 0);
    assert.match(refused.all, /Not downloading without confirmation/);
    await stopGateway();
  });

  for (const [kind, executablePath] of Object.entries(browsers)) {
    if (!executablePath) continue;
    const session = `run-${kind}`;
    writeConfig((config) => ({
      plugins: { ...config.plugins, entries: { ...config.plugins.entries, [ID]: { ...config.plugins.entries[ID], enabled: true, config: { browser: kind, executablePath } } } },
    }));
    await step(`${kind}: gateway starts`, startGateway);

    await step(`${kind}: agent logs in, fills a form, uploads, downloads, uses several tabs`, async () => {
      fs.mkdirSync(uploadDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(uploadDir, "cv.txt"), "my cv");
      const uploads = site.uploads.length;
      let formTab;
      await agent(session, [
        () => ({ action: "status" }),
        (r) => (expect(r, new RegExp(`"engine":\\s*"${kind}"`)), { action: "open", targetUrl: `${site.url}/login`, label: "work" }),
        (r) => (expect(r, /"label":\s*"work"/), { action: "snapshot", targetId: "work" }),
        (r) => ({ action: "act", request: { kind: "fill", targetId: "work", fields: [{ ref: ref(r, /textbox "User"/), type: "text", value: "ada" }, { ref: ref(r, /textbox "Pass"/), type: "text", value: "lovelace" }] } }),
        () => ({ action: "snapshot", targetId: "work", mode: "efficient" }),
        (r) => (assert.ok(!r.includes("lovelace"), "password leaked into a snapshot"), { action: "act", kind: "click", targetId: "work", ref: ref(r, /button "Sign in"/) }),
        () => ({ action: "text", targetId: "work" }),
        (r) => (expect(r, /Signed in as ada/), { action: "open", targetUrl: `${site.url}/form`, label: "form" }),
        (r) => ((formTab = /"targetId":\s*"(\w+)"/.exec(r)[1]), { action: "snapshot", targetId: formTab }),
        (r) => ({ action: "act", kind: "batch", targetId: formTab, actions: [{ kind: "type", ref: ref(r, /textbox "Name"/), text: "Ada" }, { kind: "select", ref: ref(r, /combobox "Color"/), values: ["green"] }, { kind: "fill", fields: [{ ref: ref(r, /checkbox "Agree"/), type: "checkbox", value: true }] }, { kind: "click", ref: ref(r, /button "Send"/) }] }),
        (r) => (expect(r, /"ok":\s*true/), { action: "text", targetId: "form" }),
        (r) => (expect(r, /Thanks Ada/), { action: "navigate", targetId: "work", targetUrl: `${site.url}/files` }),
        (r) => ({ action: "upload", targetId: "work", ref: ref(r, /button "Choose"/), paths: [path.join(uploadDir, "cv.txt")] }),
        () => ({ action: "act", kind: "wait", targetId: "work", text: "Uploaded cv.txt" }),
        () => ({ action: "snapshot", targetId: "work" }),
        (r) => ({ action: "download", targetId: "work", ref: ref(r, /link "Get report"/), path: `report-${kind}.txt` }),
        (r) => (expect(r, /"suggestedFilename":\s*"report\.txt"/), { action: "tabs" }),
        (r) => (expect(r, /"label":\s*"work"[\s\S]*"label":\s*"form"/), { action: "screenshot", targetId: "form" }),
        (r) => (expect(r, /Screenshot saved to/), { action: "navigate", targetId: "form", targetUrl: secret.url }),
        (r) => (expect(r, /blocked/i), { action: "emulate", timezoneId: "Europe/Rome" }),
        (r) => (expect(r, /not supported on Firefox/), "AGENT FINISHED"),
      ]);
      assert.ok(model.offered.has("browser"), `the model was only offered: ${[...model.offered].join(", ")}`);
      assert.equal(site.submissions.at(-1).name, "Ada");
      assert.equal(site.uploads.length, uploads + 1);
      assert.equal(fs.readFileSync(path.join(path.dirname(uploadDir), "downloads", `report-${kind}.txt`), "utf8"), "quarterly numbers\n");
      assert.deepEqual(secret.hits, []);
      return `${model.transcript.filter((entry) => entry.call).length} model turns`;
    });

    await step(`${kind}: CLI drives the same browser`, async () => {
      const status = await browserJson("status");
      assert.equal(status.running, true);
      assert.equal(status.engine, kind);
      const { tabs } = await browserJson("tabs");
      assert.deepEqual(tabs.map((tab) => tab.label).sort(), ["form", "work"]);
      await browserCli("navigate", `${site.url}/`, "--target-id", "work");
      assert.match((await browserCli("snapshot", "--target-id", "work")).out, /Test site/);
      assert.match((await browserCli("evaluate", "--target-id", "work", "--fn", "() => document.title")).out, /Home/);
      assert.match((await browserCli("doctor", "--deep")).out, /OK/);
    });

    await step(`${kind}: Control UI calls: tabs, live view, takeover, input`, async () => {
      const ui = await GatewayClient.connect({ port, token: TOKEN, stateDir: state });
      const request = (method, route, body, query) => ui.request("browser.request", { method, path: route, ...(body ? { body } : {}), ...(query ? { query } : {}) });
      const scoped = await ui.request("browser.request", { method: "GET", path: "/tabs", tabScope: { sessionKey: `agent:main:${session}` } });
      assert.equal(scoped.tabs.length, 2, "the panel sees the agent's tabs");
      const other = await ui.request("browser.request", { method: "GET", path: "/tabs", tabScope: { sessionKey: "agent:main:someone-else" } });
      assert.equal(other.tabs.length, 0, "another conversation does not");
      const tab = scoped.tabs.find((entry) => entry.label === "work");
      const { wsPath } = await request("POST", "/screencast", { targetId: tab.targetId, maxWidth: 800, maxHeight: 600 });
      const cast = await ui.watchScreencast(wsPath, async () => {
        await request("POST", "/act", { kind: "evaluate", targetId: tab.targetId, fn: "() => { document.body.style.background = 'teal'; }" });
      });
      assert.equal(cast.ready.targetId, tab.targetId);
      assert.ok(cast.frame.cssWidth > 0 && cast.frame.jpeg.readUInt16BE(0) === 0xffd8);
      await assert.rejects(ui.watchScreencast(wsPath), /401/, "a screencast ticket works once");
      const control = await request("POST", "/control");
      assert.equal(control.byYou, true);
      await agent(`${session}-paused`, [
        () => ({ action: "navigate", targetId: "work", targetUrl: `${site.url}/form` }),
        (r) => (expect(r, /user_has_control/), "AGENT FINISHED"),
      ]);
      const { result: box } = await request("POST", "/act", { kind: "evaluate", targetId: tab.targetId, fn: "() => { const r = document.querySelector('#count').getBoundingClientRect(); return { x: r.x + 5, y: r.y + 5 }; }" });
      await request("POST", "/operator/input", { targetId: tab.targetId, inputs: [{ kind: "clickCoords", ...box }] }, { operatorInput: true });
      const read = await request("GET", "/text", undefined, { targetId: tab.targetId, selector: "#count" });
      assert.match(read.text, /Clicked 1/);
      const shot = await request("POST", "/screenshot", { targetId: tab.targetId, type: "png" });
      const media = await fetch(`http://127.0.0.1:${port}/__openclaw__/assistant-media?source=${encodeURIComponent(shot.path)}`, { headers: { authorization: `Bearer ${TOKEN}` } });
      ui.close(); // disconnecting hands control back
      await delay(500);
      await agent(`${session}-resumed`, [
        () => ({ action: "navigate", targetId: "work", targetUrl: `${site.url}/form` }),
        (r) => (expect(r, /textbox "Name"/), "AGENT FINISHED"),
      ]);
      return `screenshot fetch by the panel: HTTP ${media.status}`;
    });

    await step(`${kind}: reloading the plugin with the browser open works`, async () => {
      assert.ok(browserProcesses().length > 0);
      await cliOk(["plugins", "reload", ID, "--wait"], { timeout: 700_000 });
      await waitForNoBrowser(10);
      await agent(session, [
        () => ({ action: "open", targetUrl: `${site.url}/account` }),
        () => ({ action: "text" }),
        (r) => (expect(r, /Signed in as ada/), "AGENT FINISHED"),
      ]);
    });

    await step(`${kind}: clean gateway stop leaves no browser`, async () => {
      assert.ok(browserProcesses().length > 0);
      await stopGateway();
      await waitForNoBrowser(5);
    });
    await step(`${kind}: after a restart the agent is still logged in`, async () => {
      await startGateway();
      await agent(session, [
        () => ({ action: "open", targetUrl: `${site.url}/account` }),
        () => ({ action: "text" }),
        (r) => (expect(r, /Signed in as ada/), "AGENT FINISHED"),
      ]);
    });
    await step(`${kind}: a killed gateway leaves no browser, and the login is kept`, async () => {
      await delay(2_500);
      await stopGateway("SIGKILL");
      await waitForNoBrowser(20);
      await startGateway();
      await agent(session, [
        () => ({ action: "navigate", targetUrl: `${site.url}/account` }),
        () => ({ action: "text" }),
        (r) => (expect(r, /Signed in as ada/), "AGENT FINISHED"),
      ]);
      await stopGateway();
    });
  }

  await step("no secrets in the gateway log", async () => {
    const log = fs.readFileSync(logFile, "utf8");
    for (const sid of site.sessions) assert.ok(!log.includes(sid), "a session cookie was logged");
    assert.ok(!log.includes("lovelace"), "a password was logged");
    assert.ok(!log.includes(TOKEN), "the gateway token was logged");
  });
  await step("update to a newer build keeps config and profiles", async () => {
    const before = JSON.parse(fs.readFileSync(configPath, "utf8")).plugins.entries[ID];
    await cliOk(["plugins", "install", `npm-pack:${tarball}`, "--force", "--accept-capabilities"], { timeout: 900_000 });
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")).plugins.entries[ID].config, before.config);
    if (Object.values(browsers).some(Boolean)) assert.ok(fs.existsSync(path.join(state, "browser-firefox/profiles/openclaw")));
  });
  await step("switch back: bundled browser answers again", async () => {
    await cliOk(["plugins", "disable", ID]);
    await cliOk(["plugins", "enable", "browser"]);
    await startGateway();
    const status = await browserJson("status");
    assert.equal(status.engine, "chromium");
    await stopGateway();
  });
  await step("switch to Firefox again", async () => {
    await cliOk(["plugins", "disable", "browser"]);
    await cliOk(["plugins", "enable", ID]);
    await startGateway();
    assert.notEqual((await browserJson("status")).engine, "chromium");
    await stopGateway();
  });
  await step("uninstall, bundled browser works without leftovers in config", async () => {
    await cliOk(["plugins", "uninstall", ID, "--force"]);
    await cliOk(["plugins", "enable", "browser"]);
    await cliOk(["config", "validate"]);
    const { plugins } = JSON.parse(fs.readFileSync(configPath, "utf8"));
    // OpenClaw itself leaves this marker for every plugin the user uninstalled.
    assert.deepEqual(plugins.entries[ID], { enabled: false });
    await startGateway();
    assert.equal((await browserJson("status")).engine, "chromium");
  });
} finally {
  await stopGateway().catch(() => {});
  await Promise.all([site.close(), secret.close(), model.close()]);
  console.log(`\n${results.join("\n")}\n\nstate: ${state}`);
  if (failed) console.log(`gateway log tail:\n${fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").slice(-3000) : ""}`);
  else fs.rmSync(state, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
