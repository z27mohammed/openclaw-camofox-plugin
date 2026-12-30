// browser.request: the Gateway method behind the CLI and the Control UI Browser panel.
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { ErrorCodes, errorShape } from "openclaw/plugin-sdk/gateway-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/security-runtime";
import { asNullableRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { normalizeBrowserRequestPath, resolveRequestedBrowserProfile } from "./bundled/browser/request-policy.js";
import { resolveConfig } from "./firefox/config.js";
import { dispatch } from "./firefox/runtime.js";
import { isSessionTab, trackSessionTab, untrackSessionTab } from "./firefox/session-tabs.js";

type GatewayHandler = Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1];
type TabRecord = { targetId: string; tabId?: string };

const METHODS = new Set(["GET", "POST", "DELETE"]);
const MAX_TIMEOUT_MS = 10 * 60_000;

/** The panel shows one conversation's tabs: those its session opened, plus tabs it mentions. */
function applyTabScope(params: {
  scope: Record<string, unknown>;
  method: string;
  path: string;
  profile: string;
  body: Record<string, unknown> | null;
  result: unknown;
}): unknown {
  const { method, path, profile, result } = params;
  const sessionKey = params.scope.sessionKey as string;
  const record = asNullableRecord(result);
  if (method === "GET" && path === "/tabs" && Array.isArray(record?.tabs)) {
    const referenced = new Set(
      (Array.isArray(params.scope.referencedTabs) ? params.scope.referencedTabs : [])
        .map(asNullableRecord)
        .filter((tab) => tab?.target === "host" && (tab.profile ?? profile) === profile)
        .map((tab) => tab?.targetId),
    );
    return {
      ...record,
      tabs: (record.tabs as TabRecord[]).filter(
        (tab) =>
          referenced.has(tab.targetId) ||
          (tab.tabId && referenced.has(tab.tabId)) ||
          isSessionTab(profile, tab.targetId, sessionKey),
      ),
    };
  }
  const opened =
    method === "POST" && path === "/tabs/open"
      ? record?.targetId
      : path === "/operator/input"
        ? asNullableRecord(record?.openedTab)?.targetId
        : undefined;
  if (typeof opened === "string") {
    trackSessionTab(profile, opened, sessionKey);
  }
  if (method === "DELETE" && path.startsWith("/tabs/")) {
    untrackSessionTab(profile, decodeURIComponent(path.slice(6)), sessionKey);
  }
  return result;
}

export const handleBrowserRequest: GatewayHandler = async ({
  params,
  respond,
  client,
  signal: invocationSignal,
  hasCurrentClientAuthority,
}) => {
  const reject = (...error: Parameters<typeof errorShape>) =>
    respond(false, undefined, errorShape(...error));
  const method = String(params.method ?? "").trim().toUpperCase();
  const path = normalizeBrowserRequestPath(String(params.path ?? ""));
  const query = asNullableRecord(params.query) ?? {};
  const body = params.body;
  if (!METHODS.has(method) || !path) {
    reject(ErrorCodes.INVALID_REQUEST, "method (GET, POST, or DELETE) and path are required");
    return;
  }
  if (params.target === "node" || params.node) {
    reject(
      ErrorCodes.INVALID_REQUEST,
      "Running the browser on a node is not supported on Firefox. Use the Gateway host.",
      { details: { code: "BROWSER_CAPABILITY_UNSUPPORTED" } },
    );
    return;
  }
  if (path === "/dashboard" || params.dashboard !== undefined) {
    reject(ErrorCodes.INVALID_REQUEST, "Browser dashboards are not supported on Firefox.", {
      details: { code: "BROWSER_CAPABILITY_UNSUPPORTED" },
    });
    return;
  }
  const scope = params.tabScope === undefined ? undefined : asNullableRecord(params.tabScope);
  if (scope === null || (scope && typeof scope.sessionKey !== "string")) {
    reject(ErrorCodes.INVALID_REQUEST, "tabScope requires a sessionKey");
    return;
  }
  if (path === "/login") {
    respond(true, { login: null }); // the panel polls this; there is no sign-in handoff on Firefox
    return;
  }
  if (path.startsWith("/login/") || path === "/extension/relay") {
    reject(ErrorCodes.INVALID_REQUEST, "This browser feature is not supported on Firefox.", {
      details: { code: "BROWSER_CAPABILITY_UNSUPPORTED" },
    });
    return;
  }

  const connectionSignal = client?.connectionSignal;
  const signals = [invocationSignal, connectionSignal].filter((entry) => entry !== undefined);
  const isCurrent = () =>
    client?.invalidated !== true &&
    !connectionSignal?.aborted &&
    hasCurrentClientAuthority?.() !== false;
  const timeoutMs =
    typeof params.timeoutMs === "number" && params.timeoutMs > 0
      ? Math.min(params.timeoutMs, MAX_TIMEOUT_MS)
      : undefined;
  try {
    const result = await dispatch({
      method: method as "GET" | "POST" | "DELETE",
      path,
      query,
      body,
      ...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
      ...(client && connectionSignal
        ? { requester: { connId: client.connId, signal: connectionSignal, isCurrent } }
        : {}),
    });
    if (!isCurrent()) {
      reject(ErrorCodes.UNAVAILABLE, "Browser requester is no longer active");
      return;
    }
    if (result.status >= 400) {
      const message = asNullableRecord(result.body)?.error ?? `browser request failed (${result.status})`;
      reject(
        result.status >= 500 ? ErrorCodes.UNAVAILABLE : ErrorCodes.INVALID_REQUEST,
        String(message),
        { details: result.body },
      );
      return;
    }
    respond(
      true,
      scope
        ? applyTabScope({
            scope,
            method,
            path,
            profile:
              resolveRequestedBrowserProfile({ query, body }) ?? resolveConfig().defaultProfile,
            body: asNullableRecord(body),
            result: result.body,
          })
        : result.body,
    );
  } catch (error) {
    reject(ErrorCodes.UNAVAILABLE, formatErrorMessage(error));
  }
};
