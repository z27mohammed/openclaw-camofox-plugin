// Vendored from openclaw/openclaw extensions/browser/src/browser-proxy-timeouts.ts (MIT). Do not edit; see scripts/vendor.mjs.
import { MAX_TIMER_TIMEOUT_MS, resolveTimerTimeoutMs } from "../support/number-runtime.js";
import { BROWSER_STARTUP_TIMEOUT_MS } from "./browser/constants.js";

const DEFAULT_BROWSER_PROXY_TIMEOUT_MS = 20_000;
const BROWSER_PROXY_GATEWAY_TIMEOUT_SLACK_MS = 5_000;

export function resolveBrowserProxyTimeoutMs(timeoutMs?: number): number {
  return resolveTimerTimeoutMs(timeoutMs, DEFAULT_BROWSER_PROXY_TIMEOUT_MS);
}

export function resolveBrowserProxyTimeouts(timeoutMs?: number) {
  const proxyTimeoutMs = Math.min(
    resolveBrowserProxyTimeoutMs(timeoutMs),
    MAX_TIMER_TIMEOUT_MS - BROWSER_STARTUP_TIMEOUT_MS - 2 * BROWSER_PROXY_GATEWAY_TIMEOUT_SLACK_MS,
  );
  const nodeInvokeTimeoutMs =
    proxyTimeoutMs + BROWSER_STARTUP_TIMEOUT_MS + BROWSER_PROXY_GATEWAY_TIMEOUT_SLACK_MS;
  const gatewayTimeoutMs = nodeInvokeTimeoutMs + BROWSER_PROXY_GATEWAY_TIMEOUT_SLACK_MS;
  return { proxyTimeoutMs, nodeInvokeTimeoutMs, gatewayTimeoutMs };
}
