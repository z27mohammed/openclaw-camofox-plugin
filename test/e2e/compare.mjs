// Runs the same tool calls on the same local pages through the bundled browser (Chromium) and this plugin,
// and compares what the agent gets back.
//   CHROMIUM_BIN=... CAMOUFOX_BIN=... FIREFOX_BIN=... node test/e2e/compare.mjs <plugin.tgz>
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startSite } from "../site.mjs";

const ID = "openclaw-camofox-plugin";
const TOKEN = "compare-token";
const site = await startSite();
const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

async function withGateway(kind, run) {
  const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ocfx-cmp-${kind}-`)));
  const configPath = path.join(state, "openclaw.json");
  const port = await freePort();
  const env = { ...process.env, HOME: state, OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: configPath, OPENCLAW_GATEWAY_PORT: String(port), OPENCLAW_NO_AUTO_UPDATE: "1", NO_COLOR: "1" };
  const bundled = kind === "chromium";
  const config = {
    gateway: { mode: "local", port, bind: "loopback", auth: { mode: "token", token: TOKEN } },
    tools: { profile: "full" },
    browser: { ssrfPolicy: { allowedHostnames: ["127.0.0.1"] }, ...(bundled ? { executablePath: process.env.CHROMIUM_BIN, noSandbox: true, headless: true, localLaunchTimeoutMs: 120_000, localCdpReadyTimeoutMs: 120_000 } : {}) },
  };
  fs.writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  if (!bundled) {
    execFileSync("openclaw", ["plugins", "install", `npm-pack:${path.resolve(process.argv[2])}`, "--force", "--accept-capabilities"], { env, stdio: "ignore", timeout: 900_000 });
    const installed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    installed.plugins.entries.browser = { enabled: false };
    installed.plugins.entries[ID] = { enabled: true, config: { browser: kind, executablePath: process.env[`${kind.toUpperCase()}_BIN`] } };
    fs.writeFileSync(configPath, JSON.stringify(installed), { mode: 0o600 });
  }
  const log = fs.openSync(path.join(state, "gateway.log"), "a");
  const gateway = spawn("openclaw", ["gateway", "run", "--port", String(port), "--bind", "loopback"], { env, stdio: ["ignore", log, log] });
  const invoke = async (args) => {
    for (;;) {
      const response = await fetch(`http://127.0.0.1:${port}/tools/invoke`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ tool: "browser", args }),
      }).catch(() => null);
      const body = await response?.json().catch(() => null);
      if (!body || /are starting/.test(body.error?.message ?? "")) {
        assert.equal(gateway.exitCode, null, "gateway exited");
        await delay(1_000);
        continue;
      }
      if (body.ok) return body.result;
      // The HTTP reply hides the reason; the agent would see it, and so does the log.
      const reason = fs.readFileSync(path.join(state, "gateway.log"), "utf8").split(/tools-invoke\]? tool execution failed: |tools-invoke: tool execution failed: /).slice(1).at(-1);
      return { error: reason?.split(/\n\d{4}-/)[0].trim() ?? body.error?.message ?? JSON.stringify(body) };
    }
  };
  try {
    // Cold starts can time out on a slow machine; that is not what this compares.
    for (let i = 0; i < 10; i += 1) {
      const started = await invoke({ action: "start", timeoutMs: 120_000 });
      const warm = started.error ? started : await invoke({ action: "open", targetUrl: `${site.url}/`, timeoutMs: 60_000 });
      if (!warm.error) break;
    }
    for (const tab of (await invoke({ action: "tabs" })).details?.tabs ?? []) await invoke({ action: "close", targetId: tab.targetId });
    return await run(invoke);
  } catch (error) {
    const lines = fs.readFileSync(path.join(state, "gateway.log"), "utf8").split("\n").filter((line) => /browser|tool/i.test(line));
    console.error(`${kind} gateway log:\n${lines.slice(-15).join("\n")}`);
    throw error;
  } finally {
    const exited = new Promise((resolve) => gateway.once("exit", resolve));
    gateway.kill("SIGTERM");
    await exited;
    fs.rmSync(state, { recursive: true, force: true });
  }
}

const textOf = (result) => (result.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");
const ref = (result, pattern) => {
  const line = textOf(result).split("\n").find((entry) => pattern.test(entry) && entry.includes("[ref="));
  assert.ok(line, `no ref for ${pattern} in ${JSON.stringify(result).slice(0, 600)}`);
  return /\[ref=([^\]]+)\]/.exec(line)[1];
};
/** Ids, refs, ports and paths differ on every run; everything else is compared. */
const normalize = (text) =>
  text
    .replaceAll(site.url, "SITE")
    .replace(/\[ref=[^\]]+\]/g, "[ref]")
    .replace(/"(targetId|tabId|suggestedTargetId|openedAt|closedAt)":( ?)"[^"]+"/g, '"$1":$2"ID"')
    .replace(/<<<[^>]*>>>/g, "<<<boundary>>>")
    .replace(/id="[^"]+"/g, 'id="X"')
    .replace(/[\w/.-]*\/(downloads|media)\/[\w/.() -]+/g, "PATH");
const keys = (value) => Object.keys(value ?? {}).sort();

async function scenario(invoke) {
  const seen = [];
  const call = async (name, args) => {
    const result = await invoke(args);
    seen.push({ name, text: normalize(textOf(result)), details: keys(result.details), error: result.error && normalize(result.error) });
    return result;
  };
  const go = (route) => ({ action: "navigate", targetUrl: `${site.url}${route}` });
  await call("open", { action: "open", targetUrl: `${site.url}/form`, label: "t" });
  let form = await call("snapshot form", { action: "snapshot" });
  await call("snapshot efficient", { action: "snapshot", mode: "efficient" });
  await call("snapshot query", { action: "snapshot", query: "email" });
  await call("snapshot aria format", { action: "snapshot", snapshotFormat: "aria" });
  form = await call("snapshot again", { action: "snapshot" }); // only the newest snapshot's refs are valid
  await call("type", { action: "act", kind: "type", ref: ref(form, /"Name"/), text: "Ada" });
  await call("select", { action: "act", kind: "select", ref: ref(form, /"Color"/), values: ["green"] });
  await call("fill", { action: "act", kind: "fill", fields: [{ ref: ref(form, /"Agree"/), type: "checkbox", value: true }] });
  await call("click submit", { action: "act", kind: "click", ref: ref(form, /"Send"/) });
  await call("text", { action: "text" });
  await call("navigate", go("/"));
  await call("tabs", { action: "tabs" });
  await call("evaluate", { action: "act", kind: "evaluate", fn: "() => ({ title: document.title, n: 1 + 1 })" });
  const home = await call("snapshot home", { action: "snapshot" });
  await call("batch", { action: "act", kind: "batch", actions: [{ kind: "hover", ref: ref(home, /Hover me/) }, { kind: "click", ref: ref(home, /"Count"/) }] });
  await call("bad ref", { action: "act", kind: "click", ref: "e99999" });
  await call("missing selector", { action: "text", selector: "#nope" });
  await call("frames", go("/frames"));
  await call("snapshot frames", { action: "snapshot" });
  const dialogs = (await call("dialogs", go("/dialogs"))) && (await invoke({ action: "snapshot" }));
  await call("click opens dialog", { action: "act", kind: "click", ref: ref(dialogs, /"Confirm"/) });
  await call("dialog", { action: "dialog", accept: true });
  await call("console", { action: "console" });
  const files = (await call("files", go("/files"))) && (await invoke({ action: "snapshot" }));
  await call("download", { action: "download", ref: ref(files, /"Get report"/), path: "cmp.txt" });
  await call("screenshot", { action: "screenshot" });
  await call("private address", { action: "navigate", targetUrl: "http://169.254.169.254/" });
  await call("file url", { action: "navigate", targetUrl: "file:///etc/passwd" });
  await call("focus", { action: "focus", targetId: "t" });
  await call("close", { action: "close", targetId: "t" });
  return seen;
}

const bundled = await withGateway("chromium", scenario);
let worst = 0;
for (const kind of (process.env.ONLY ?? "camoufox,firefox").split(",")) {
  if (!process.env[`${kind.toUpperCase()}_BIN`]) continue;
  const ours = await withGateway(kind, scenario);
  console.log(`\n## ${kind} compared with the bundled browser on Chromium\n\n| Call | Text | Detail fields |\n| --- | --- | --- |`);
  const diffs = [];
  for (const [index, theirs] of bundled.entries()) {
    const mine = ours[index];
    const sameText = mine.text === theirs.text && mine.error === theirs.error;
    const missing = theirs.details.filter((key) => !mine.details.includes(key));
    const extra = mine.details.filter((key) => !theirs.details.includes(key));
    const fields = missing.length || extra.length ? [missing.length && `missing ${missing}`, extra.length && `extra ${extra}`].filter(Boolean).join("; ") : "same";
    console.log(`| ${theirs.name} | ${sameText ? "same" : "differs"} | ${fields} |`);
    if (!sameText) diffs.push({ name: theirs.name, theirs: theirs.error ?? theirs.text, mine: mine.error ?? mine.text });
    // An action must fail or succeed the same way on both.
    if (Boolean(mine.error) !== Boolean(theirs.error)) worst = 1;
  }
  for (const { name, theirs, mine } of diffs) {
    console.log(`\n--- ${name}: bundled\n${theirs.slice(0, 1500)}\n--- ${name}: ${kind}\n${mine.slice(0, 1500)}`);
  }
}
await site.close();
process.exit(worst);
