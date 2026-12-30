// Copies the bundled browser plugin's tool, CLI and formatting layer (MIT, OpenClaw Foundation)
// into src/bundled so the tool contract stays byte-for-byte the same.
//   node scripts/vendor.mjs <openclaw-checkout>           copy
//   node scripts/vendor.mjs <openclaw-checkout> --check   list upstream drift, exit 1 if any
// Files in src/bundled that are NOT listed here are this plugin's own Firefox shims.
// Imports of private-local SDK subpaths (untyped, for bundled plugins only) are pointed at src/support.
import fs from "node:fs";
import path from "node:path";

const FILES = `
browser-gateway-contract.ts browser-proxy-timeouts.ts browser-tool-action-facts.ts browser-tool-binding.ts
browser-tool-dispatch.ts browser-tool.runtime.ts browser-tool.schema.ts
browser-tool.screenshot.ts browser-tool.snapshot.ts
browser/act-kinds.ts browser/act-policy.ts browser/cdp-ax.ts browser/client-actions-types.ts
browser/client-actions.ts browser/client-actions.types.ts browser/client-request.ts browser/client.ts
browser/client.types.ts browser/constants.ts browser/download-types.ts browser/errors.ts
browser/evaluate-source.ts browser/form-fields.ts browser/output-directories.ts browser/output-files.ts
browser/page-function-runtime.ts browser/paths.ts browser/profile.types.ts browser/pw-role-snapshot.ts browser/request-policy.ts
browser/routes/agent.act.normalize.ts browser/routes/agent.snapshot.plan.ts browser/routes/route-numeric.ts
browser/screenshot-annotate.ts browser/screenshot-sharing.ts browser/screenshot.ts
browser/sensitive-field-values.ts browser/snapshot-roles.ts browser/snapshot-urls.ts browser/timer-delay.ts
browser/url-pattern.ts browser/vision.ts
cli/browser-cli-actions-input/register.ts cli/browser-cli-actions-input/shared.ts
cli/browser-cli-actions-observe.ts cli/browser-cli-debug.ts cli/browser-cli-inspect.ts
cli/browser-cli-manage.ts cli/browser-cli-resize.ts cli/browser-cli-shared.ts cli/browser-cli-state.ts
../cli-output-mode.ts
`.trim().split(/\s+/);

const PRIVATE_SDK = new Set([
  "agent-core",
  "browser-cdp",
  "cli-runtime",
  "concurrency-runtime",
  "expect-runtime",
  "number-runtime",
  "response-limit-runtime",
  "text-utility-runtime",
]);
const src = path.join(import.meta.dirname, "../src");
const EXTRA = { "packages/normalization-core/src/number-coercion.ts": "support/number-runtime.ts" };

const [checkout, flag] = process.argv.slice(2);
if (!checkout) {
  console.error("usage: node scripts/vendor.mjs <openclaw-checkout> [--check]");
  process.exit(2);
}
const jobs = [
  ...FILES.map((file) => [`extensions/browser/src/${file}`, path.join("bundled", file)]),
  ...Object.entries(EXTRA),
];
const drift = [];
for (const [upstream, local] of jobs) {
  const source = path.join(checkout, upstream);
  const target = path.join(src, local);
  const toSupport = path.relative(path.dirname(target), path.join(src, "support")).replaceAll("\\", "/") || ".";
  const next = fs.existsSync(source)
    ? `// Vendored from openclaw/openclaw ${path.posix.normalize(upstream)} (MIT). Do not edit; see scripts/vendor.mjs.\n${fs
        .readFileSync(source, "utf8")
        .replaceAll("\r\n", "\n")
        .replace(/"openclaw\/plugin-sdk\/([\w-]+)"/g, (whole, name) =>
          PRIVATE_SDK.has(name) ? `"${toSupport.startsWith(".") ? "" : "./"}${toSupport}/${name}.js"` : whole,
        )
        .replace('"./string-coerce.ts"', '"openclaw/plugin-sdk/string-coerce-runtime"')}`
    : null;
  const current = fs.existsSync(target) ? fs.readFileSync(target, "utf8").replaceAll("\r\n", "\n") : null;
  if (next === current) continue;
  drift.push(next === null ? `${upstream} (removed upstream)` : upstream);
  if (flag !== "--check" && next !== null) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, next);
  }
}
console.log(
  drift.length
    ? `${flag === "--check" ? "drifted" : "updated"}:\n  ${drift.join("\n  ")}`
    : "vendored files match upstream",
);
if (flag === "--check" && drift.length) process.exit(1);