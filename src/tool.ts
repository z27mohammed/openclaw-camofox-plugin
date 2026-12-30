// The agent's `browser` tool definition: the bundled schema with a Firefox description. Execution lives in
// tool-run.ts and loads on the first call.
import type { AnyAgentTool, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import type { BrowserScreenshotOptions } from "./bundled/browser-tool.screenshot.js";
import {
  BrowserToolOutputSchema,
  createBrowserToolSchema,
  resolveBrowserToolCapabilities,
  type BrowserToolCapabilities,
} from "./bundled/browser-tool.schema.js";
export type ToolOptions = {
  sessionKey?: string;
  binding?: unknown;
  allowHostControl?: boolean;
  sandboxed?: boolean;
  screenshots: BrowserScreenshotOptions;
};

export const UNSUPPORTED_ACTIONS: Record<string, string> = {
  importprofile:
    "importprofile is not supported on Firefox: it copies cookies from Chrome-family browsers. Sign in through the Browser panel instead.",
  requestLogin:
    "requestLogin is not supported on Firefox. Ask the user to open the Browser panel in the Control UI, take control, sign in there, then continue on the same tab.",
  judge: "judge is not supported on Firefox. Use action=text or action=snapshot instead.",
};
function resolveCapabilities(evaluateEnabled: boolean, tabBound: boolean): BrowserToolCapabilities {
  const all = resolveBrowserToolCapabilities({ evaluateEnabled, tabBound });
  return { ...all, actions: all.actions.filter((action) => !(action in UNSUPPORTED_ACTIONS)) };
}

function describe(capabilities: BrowserToolCapabilities, options: ToolOptions): string {
  const evaluate = capabilities.actKinds.includes("evaluate");
  return [
    `Control the browser via OpenClaw's browser control server. Available actions: ${capabilities.actions.join(", ")}.`,
    "This browser is Firefox (Camoufox or stock Firefox), not Chrome.",
    "If the user says the page is open, start with action=tabs and use that tab’s targetId. Do not open another copy, even when given a URL. A compact snapshot shows controls and can omit the answer.",
    "Never ask for an email, password or code in chat. When a site requires sign-in, ask the user to open the Browser panel in the Control UI, take control and sign in there; logins persist in the profile.",
    ...(capabilities.tabBound
      ? []
      : [
          "Browser choice: omit profile to use the configured default (normally the isolated OpenClaw-managed `openclaw` browser). Use action=profiles to list the others. Do not assume a profile name.",
        ]),
    "When using refs from snapshot (e.g. e12), keep the same tab: prefer passing targetId from the snapshot response into subsequent actions (act/click/type/etc). For tab operations, targetId also accepts tabId handles (t1) and labels from action=tabs.",
    "For multi-step browser work, login checks, stale refs or duplicate tabs, use the browser-automation skill when it is available.",
    "Refs come from the latest snapshot of that tab and stay valid until it navigates.",
    "Repeated compatible snapshots with stable document identity mark newly appeared ref-bearing elements with [new].",
    "navigate returns the loaded page's compact snapshot inline (efficient interactive tier; use action=snapshot for a full snapshot); do not call snapshot after navigate. Batch act results that report a cross-document navigation also include fresh page state; After a single act that triggers navigation, snapshot before using refs.",
    "Use snapshot+act for UI automation. Avoid act:wait by default; use only in exceptional cases when no reliable UI state exists.",
    "For page prose, use action=text with optional selector and maxChars; it reads the first selector match, else article, main, or body. Use efficient snapshots for controls; they omit most prose.",
    "Use snapshot query to keep lines matching all whitespace-separated tokens, case-insensitively; matching lines retain element refs.",
    "Use requests for the recent network log; filter matches URL/type, limit defaults to 50, and clear=true clears the collected log after reading.",
    "Use errors for page errors; limit defaults to 50, clear=true clears after reading.",
    "Use emulate with colorScheme. device, timezoneId and locale are not supported on Firefox.",
    "For file chooser uploads, pass the trigger ref with paths in the same upload call when available; use paths-only arming only when a later trigger is intentional. Use inputRef or element to set a file input directly.",
    evaluate ? "act:evaluate supports timeoutMs." : undefined,
    ...(capabilities.tabBound
      ? []
      : [
          'Only target="host" is supported: this plugin runs Firefox on the Gateway host, not in sandboxes or on nodes, and has no browser dashboards.',
          options.allowHostControl === false ? "Host target blocked by policy." : "Host target allowed.",
        ]),
  ]
    .filter(Boolean)
    .join(" ");
}

export function createBrowserTool(ctx: OpenClawPluginToolContext): AnyAgentTool {
  const config = ctx.getRuntimeConfig?.() ?? ctx.runtimeConfig ?? ctx.config;
  const binding =
    ctx.toolBindings && Object.hasOwn(ctx.toolBindings, "browser")
      ? ctx.toolBindings.browser
      : undefined;
  const channel = ctx.deliveryContext?.channel ?? ctx.messageChannel;
  const options: ToolOptions = {
    sessionKey: ctx.sessionKey,
    binding,
    allowHostControl: ctx.browser?.allowHostControl,
    sandboxed: Boolean(ctx.browser?.sandboxBridgeUrl),
    screenshots: {
      agentId: ctx.agentId,
      agentDir: ctx.agentDir,
      workspaceDir: ctx.workspaceDir,
      ...(ctx.activeModel
        ? { activeModel: { provider: ctx.activeModel.provider, model: ctx.activeModel.modelId } }
        : {}),
      ...(ctx.sessionKey || channel ? { mediaScope: { sessionKey: ctx.sessionKey, channel } } : {}),
    },
  };
  const capabilities = resolveCapabilities(
    config?.browser?.evaluateEnabled !== false,
    binding !== undefined,
  );
  return {
    label: "Browser",
    name: "browser",
    resultContentSource: "network",
    description: describe(capabilities, options),
    parameters: createBrowserToolSchema(capabilities),
    outputSchema: BrowserToolOutputSchema,
    execute: async (_toolCallId, args, signal) => {
      ctx.assertInvocationCurrent?.();
      const { runBrowserTool } = await import("./tool-run.js");
      return await runBrowserTool(args as Record<string, unknown>, signal, options, capabilities);
    },
  };
}