// Runs the agent's `browser` calls: bundled dispatch and result formats on top of the Firefox routes.
import type { AgentToolResult } from "openclaw/plugin-sdk/tool-results";
import { jsonResult, readPositiveIntegerParam, readStringParam } from "openclaw/plugin-sdk/channel-actions";
import { readRuntimeConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { asNullableRecord, readStringValue } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/string-coerce-runtime";
import { isBrowserLifecycleAction } from "./bundled/browser-tool-action-facts.js";
import { applyBrowserTabToolBinding, parseBrowserTabToolBinding } from "./bundled/browser-tool-binding.js";
import { executeBrowserTabAction, isTabNotFoundError } from "./bundled/browser-tool-dispatch.js";
import { createBrowserToolSessionTabs, forgetProfileTabs } from "./bundled/browser-tool-session-tabs.js";
import {
  BROWSER_ACT_REQUEST_KEYS,
  type BrowserToolCapabilities,
} from "./bundled/browser-tool.schema.js";
import type { browserAct } from "./bundled/browser/client-actions.js";
import {
  browserDoctor,
  browserProfiles,
  browserStart,
  browserStatus,
  browserStop,
} from "./bundled/browser/client.js";
import { DEFAULT_BROWSER_ACTION_TIMEOUT_MS } from "./bundled/browser/constants.js";
import { findProfile, resolveConfig } from "./firefox/config.js";
import { BROWSER_OPERATOR_CONTROL_MESSAGE } from "./firefox/control.js";
import { control } from "./firefox/runtime.js";
import { UNSUPPORTED_ACTIONS, type ToolOptions } from "./tool.js";

const TAB_DETAIL_ACTIONS = new Set(
  "open focus navigate screenshot snapshot text requests errors console emulate act".split(" "),
);

function readActRequest(params: Record<string, unknown>) {
  const nested = asNullableRecord(params.request);
  if (!nested && !readStringParam(params, "kind")) {
    return undefined;
  }
  const request: Record<string, unknown> = { ...nested };
  const otherKind =
    typeof request.kind === "string" &&
    typeof params.kind === "string" &&
    request.kind !== params.kind;
  for (const key of BROWSER_ACT_REQUEST_KEYS) {
    if (
      !Object.hasOwn(request, key) &&
      Object.hasOwn(params, key) &&
      (!otherKind || key === "targetId")
    ) {
      request[key] = params[key];
    }
  }
  return request as Parameters<typeof browserAct>[1];
}

/** Refuses what would silently run somewhere other than where the caller asked. */
function assertHostTarget(params: Record<string, unknown>, options: ToolOptions) {
  const target = readStringParam(params, "target");
  if (params.dashboard) {
    throw new Error("Browser dashboards are not supported on Firefox. Use a normal tab instead.");
  }
  if (target === "node" || readStringParam(params, "node")) {
    throw new Error(
      'Running the browser on a node is not supported on Firefox. Omit target and node, or use target="host".',
    );
  }
  if (target === "sandbox" || (options.sandboxed && target !== "host")) {
    throw new Error(
      'The sandbox browser is Chromium and is not supported on Firefox. Use target="host" if this session may control the host browser.',
    );
  }
  if (options.allowHostControl === false) {
    throw new Error("Host browser control is disabled by sandbox policy.");
  }
}

function withTabDetails(result: AgentToolResult<unknown>, profile: string): AgentToolResult<unknown> {
  const details = asNullableRecord(result.details);
  const targetId = readStringValue(details?.targetId);
  if (!details || !targetId || details.ok === false) {
    return result;
  }
  const url = readStringValue(details.url);
  const title = readStringValue(details.title);
  return {
    ...result,
    details: {
      ...details,
      // The Control UI opens this tab in its panel.
      browserTab: {
        targetId,
        profile,
        target: "host",
        ...(url && /^https?:/.test(url) ? { url: truncateUtf16Safe(url, 2_048) } : {}),
        ...(title ? { title: truncateUtf16Safe(title, 512) } : {}),
      },
    },
  };
}

async function execute(
  rawParams: Record<string, unknown>,
  signal: AbortSignal | undefined,
  options: ToolOptions,
  capabilities: BrowserToolCapabilities,
): Promise<AgentToolResult<unknown>> {
  const binding = options.binding === undefined ? undefined : parseBrowserTabToolBinding(options.binding);
  let params = binding ? applyBrowserTabToolBinding(rawParams, binding) : rawParams;
  const action = readStringParam(params, "action", { required: true });
  if (UNSUPPORTED_ACTIONS[action]) {
    throw new Error(UNSUPPORTED_ACTIONS[action]);
  }
  if (!capabilities.actions.some((candidate) => candidate === action)) {
    throw new Error(`browser action ${JSON.stringify(action)} is unavailable for this run.`);
  }
  assertHostTarget(params, options);
  const profile = findProfile(resolveConfig(), readStringParam(params, "profile")).name;
  const requestedTimeoutMs = readPositiveIntegerParam(params, "timeoutMs", {
    message: "timeoutMs must be a positive integer.",
  });

  if (isBrowserLifecycleAction(action)) {
    const client = { profile, timeoutMs: requestedTimeoutMs, signal };
    switch (action) {
      case "doctor":
        return jsonResult(await browserDoctor(undefined, client));
      case "profiles":
        return jsonResult({ profiles: await browserProfiles(undefined, client), systemProfiles: [] });
      case "start":
        // A cold Firefox start takes longer than the client's default for Chrome.
        await browserStart(undefined, { ...client, timeoutMs: requestedTimeoutMs ?? 120_000 });
        break;
      case "stop":
        await browserStop(undefined, { ...client, timeoutMs: requestedTimeoutMs ?? 30_000 });
        forgetProfileTabs(profile);
        break;
      default:
    }
    return jsonResult(await browserStatus(undefined, client));
  }

  const sessionTabs = createBrowserToolSessionTabs({ sessionKey: options.sessionKey, profile });
  const nested = asNullableRecord(params.request);
  const hasTarget = [params.targetId, nested?.targetId].some(
    (value) => typeof value === "string" && value.trim(),
  );
  const current =
    binding || hasTarget || action === "tabs" || action === "open" ? undefined : sessionTabs.current();
  if (current) {
    params = {
      ...params,
      targetId: current,
      ...(nested ? { request: { ...nested, targetId: current } } : {}),
    };
  }
  let result: AgentToolResult<unknown>;
  try {
    result = await executeBrowserTabAction({
      getConfig: readRuntimeConfig,
      action,
      actRequest: action === "act" ? readActRequest(params) : undefined,
      params,
      profile,
      defaultProfile: profile,
      proxyRequest: null,
      sessionTabs,
      capabilities,
      isUserBrowserProfile: false,
      toolTimeoutMs: requestedTimeoutMs ?? DEFAULT_BROWSER_ACTION_TIMEOUT_MS,
      requestedTimeoutMs,
      signal,
      opts: { ...options.screenshots, agentSessionKey: options.sessionKey },
      ...(current ? { implicitTargetId: current } : {}),
      ...(binding ? { boundTargetId: binding.targetId } : {}),
      onTabActivity: () => {},
    });
  } catch (error) {
    if (current && isTabNotFoundError(error)) {
      sessionTabs.forget(current); // the next call without a target uses the profile's default tab
    }
    throw error;
  }
  return TAB_DETAIL_ACTIONS.has(action) ? withTabDetails(result, profile) : result;
}

/** Runs one call, telling the agent plainly when the user has taken over the browser. */
export async function runBrowserTool(
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  options: ToolOptions,
  capabilities: BrowserToolCapabilities,
): Promise<AgentToolResult<unknown>> {
  let result: AgentToolResult<unknown>;
  try {
    result = await execute(params, signal, options, capabilities);
  } catch (error) {
    if (!String(error).includes(BROWSER_OPERATOR_CONTROL_MESSAGE)) {
      throw error;
    }
    return jsonResult({
      status: "user_has_control",
      message:
        "The user has taken over this browser in the Browser panel, so this action was not run. Continue with other work or tell the user what you still need in the browser. You can try again once they release control; it is released automatically after 5 minutes without input.",
    });
  }
  const profile = readStringParam(params, "profile") ?? resolveConfig().defaultProfile;
  if (!control.isHeld(profile)) {
    return result;
  }
  const note =
    "Note: the user has taken over this browser in the Browser panel. You can look, but actions wait until they release control.";
  return { ...result, content: [...result.content, { type: "text", text: note }] };
}