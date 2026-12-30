// The tool must look like the bundled one. These compare against the installed OpenClaw, so a release that
// changes the contract fails here first.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { createBrowserTool } from "../../dist/tool.js";

const root = path.resolve(import.meta.dirname, "../..");
const openclaw = path.resolve(createRequire(import.meta.url).resolve("openclaw/plugin-sdk/plugin-entry"), "../../..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "openclaw.plugin.json"), "utf8"));
const bundledDir = path.join(openclaw, "dist/extensions/browser");
const bundledManifest = JSON.parse(fs.readFileSync(path.join(bundledDir, "openclaw.plugin.json"), "utf8"));
const { createBrowserToolDefinition } = await import(pathToFileURL(path.join(bundledDir, "runtime-api.js")).href);

const ours = createBrowserTool({ config: {} });
const bundled = createBrowserToolDefinition({}, () => ({})).metadata;
const { version } = JSON.parse(fs.readFileSync(path.join(openclaw, "package.json"), "utf8"));
const { openclaw: { build } } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
// Releases before the one the tool was copied from may word a parameter differently.
const older = version < build.openclawVersion;
const plain = (value) => JSON.parse(JSON.stringify(value, (key, entry) => (older && key === "description" && typeof entry === "string" ? undefined : entry)));

test("same tool name, parameters and output schema as the bundled tool", () => {
  assert.equal(ours.name, bundled.name);
  const [mine, theirs] = [plain(ours.parameters), plain(bundled.parameters)];
  // Actions Firefox cannot do are not offered; everything else must match exactly.
  const missing = theirs.properties.action.enum.filter((action) => !mine.properties.action.enum.includes(action));
  const unsupported = ["importprofile", "requestLogin"].filter((action) => theirs.properties.action.enum.includes(action));
  assert.deepEqual(missing.sort(), unsupported);
  delete mine.properties.action;
  delete theirs.properties.action;
  assert.deepEqual(mine, theirs);
  assert.deepEqual(plain(ours.outputSchema), plain(bundled.outputSchema));
});

test("evaluate disappears from the schema when browser.evaluateEnabled is false", () => {
  const tool = createBrowserTool({ config: { browser: { evaluateEnabled: false } } });
  assert.ok(!plain(tool.parameters).properties.kind.enum.includes("evaluate"));
});

test("the manifest claims the same surfaces as the bundled plugin", () => {
  assert.deepEqual(manifest.contracts.tools, bundledManifest.contracts.tools);
  assert.deepEqual(manifest.activation, bundledManifest.activation);
  assert.deepEqual(manifest.toolMetadata, bundledManifest.toolMetadata);
  assert.equal(manifest.cliCommands[0].name, bundledManifest.cliCommands[0].name);
});

test("only public, typed SDK subpaths are imported", () => {
  const { exports } = JSON.parse(fs.readFileSync(path.join(openclaw, "package.json"), "utf8"));
  const bad = [];
  for (const file of fs.readdirSync(path.join(root, "dist"), { recursive: true })) {
    if (!file.endsWith(".js")) continue;
    const source = fs.readFileSync(path.join(root, "dist", file), "utf8");
    for (const [, specifier] of source.matchAll(/["'](openclaw(?:\/[\w./-]+)?)["']/g)) {
      const entry = exports[`.${specifier.slice("openclaw".length)}`];
      if (specifier.startsWith("openclaw/") && !entry?.types) bad.push(`${file}: ${specifier}`);
    }
  }
  assert.deepEqual(bad, []);
});

test("sandboxed, node and dashboard calls are refused instead of running on the host", async () => {
  const sandboxed = createBrowserTool({ config: {}, browser: { sandboxBridgeUrl: "http://127.0.0.1:1", allowHostControl: true } });
  await assert.rejects(sandboxed.execute("1", { action: "status" }), /sandbox browser .* not supported on Firefox/);
  const denied = createBrowserTool({ config: {}, browser: { allowHostControl: false } });
  await assert.rejects(denied.execute("1", { action: "status" }), /disabled by sandbox policy/);
  await assert.rejects(ours.execute("1", { action: "status", target: "node" }), /not supported on Firefox/);
  await assert.rejects(ours.execute("1", { action: "open", dashboard: "x" }), /not supported on Firefox/);
  await assert.rejects(ours.execute("1", { action: "requestLogin" }), /not supported on Firefox/);
});
