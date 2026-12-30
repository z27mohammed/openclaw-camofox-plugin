// The one place that owns browser processes. The agent tool, the CLI (through the Gateway) and the
// Control UI all come through dispatch().
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { asNullableRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  normalizeBrowserRequestPath,
  resolveRequestedBrowserProfile,
} from "../bundled/browser/request-policy.js";
import { toBoolean } from "../bundled/browser/routes/utils.js";
import { FirefoxBrowser } from "./browser.js";
import { findProfile, resolveConfig, type Profile } from "./config.js";
import {
  BROWSER_OPERATOR_CONTROL_MESSAGE,
  isInputRoute,
  OperatorControl,
  type Requester,
} from "./control.js";
import { lifecycle } from "./lifecycle.js";
import { resolveSsrfPolicy } from "./policy.js";
import { isProfileManagementRoute, runRoute, type RouteResponse } from "./routes.js";
import { stopScreencasts } from "./screencast.js";

const logger = createSubsystemLogger("browser");
const TAB_IDLE_MS = 120 * 60_000;
const MAX_TABS_PER_SESSION = 8;
const TAB_SWEEP_MS = 5 * 60_000;

export type DispatchRequest = {
  method: "GET" | "POST" | "DELETE";
  path: string;
  query?: Record<string, unknown>;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  requester?: Requester;
};

export const control = new OperatorControl();
const browsers = new Map<string, FirefoxBrowser>();
let sweeper: NodeJS.Timeout | undefined;
let closed = false;

/** Config edits that change what to launch retire the running browser; the next request starts a new one. */
export function browserFor(profile: Profile): FirefoxBrowser {
  const current = browsers.get(profile.name);
  if (
    current &&
    current.profile.kind === profile.kind &&
    current.profile.executablePath === profile.executablePath &&
    current.profile.headless === profile.headless
  ) {
    return current;
  }
  if (current?.running) {
    logger.info(`profile "${profile.name}" changed in config; restarting its browser`);
    void current.stop();
  }
  // Read the policy per connection, so tightening browser.ssrfPolicy applies at once.
  const next = new FirefoxBrowser(profile, () => resolveSsrfPolicy(resolveConfig().root));
  browsers.set(profile.name, next);
  return next;
}

export function runningBrowsers(): FirefoxBrowser[] {
  return [...browsers.values()].filter((browser) => browser.running);
}

function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const abort = () =>
      reject(signal.reason instanceof Error ? signal.reason : new Error("browser request aborted"));
    if (signal.aborted) {
      abort();
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

export async function dispatch(request: DispatchRequest): Promise<RouteResponse> {
  if (closed) {
    return { status: 503, body: { error: "The browser plugin is shutting down." } };
  }
  const config = resolveConfig();
  if (!config.enabled) {
    return { status: 503, body: { error: "Browser control is disabled (browser.enabled=false)." } };
  }
  const path = normalizeBrowserRequestPath(request.path) || "/";
  const query = request.query ?? {};
  const body = asNullableRecord(request.body) ?? {};
  let profile: Profile;
  try {
    profile = findProfile(
      config,
      isProfileManagementRoute(path) ? undefined : resolveRequestedBrowserProfile({ query, body }),
    );
  } catch (error) {
    return { status: 404, body: { error: (error as Error).message } };
  }
  const connId = request.requester?.connId;
  if (isInputRoute(request.method, path) && !isProfileManagementRoute(path)) {
    if (!control.admits(profile.name, connId)) {
      return { status: 409, body: { error: BROWSER_OPERATOR_CONTROL_MESSAGE } };
    }
    if (toBoolean(query.operatorInput)) {
      control.noteInput(profile.name, connId);
    }
  }
  const browser = browserFor(profile);
  const deadline = new AbortController();
  const began = Date.now();
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  // Launching has its own limit and can take a minute on a small server, so the clock starts after it.
  const checkDeadline = () => {
    if (settled || !request.timeoutMs) {
      return;
    }
    if (browser.launching) {
      void browser.launching.then(checkDeadline, checkDeadline);
      return;
    }
    const left = Math.max(began, browser.startedAt) + request.timeoutMs - Date.now();
    if (left > 0) {
      timer = setTimeout(checkDeadline, left);
      return;
    }
    deadline.abort(
      new Error(`browser ${request.method} ${path} timed out after ${request.timeoutMs}ms`),
    );
  };
  checkDeadline();
  const signal = AbortSignal.any(
    request.signal ? [request.signal, deadline.signal] : [deadline.signal],
  );
  try {
    const work = runRoute({
      config,
      profile,
      browser,
      control,
      policy: resolveSsrfPolicy(config.root),
      browserFor,
      method: request.method,
      path,
      query,
      body,
      signal,
      ...(request.requester ? { requester: request.requester } : {}),
    });
    // The page work itself cannot always be cancelled; the caller still gets its answer on time.
    work.catch(() => {});
    return await Promise.race([work, rejectOnAbort(signal)]);
  } finally {
    settled = true;
    clearTimeout(timer);
  }
}
/** For the agent tool: the body, or an error carrying the route's status and code. */
export async function dispatchLocal(request: DispatchRequest): Promise<unknown> {
  const { status, body } = await dispatch(request);
  if (status < 400) {
    return body;
  }
  const details = asNullableRecord(body) ?? {};
  throw Object.assign(new Error(String(details.error ?? `HTTP ${status}`)), {
    name: "BrowserServiceError", // as upstream names it
    status,
    ...(details.code ? { code: details.code } : {}),
    ...(details.reason ? { reason: details.reason } : {}),
  });
}

// --- tabs per session ---

export async function closeSessionTabs(sessionKey: string): Promise<void> {
  for (const browser of browsers.values()) {
    for (const tab of browser.visibleTabs()) {
      if (tab.sessions.delete(sessionKey) && !tab.sessions.size) {
        await browser.closeTab(tab).catch(() => {});
      }
    }
  }
}

async function sweepTabs() {
  if (resolveConfig().root.browser?.tabCleanup?.enabled === false) {
    return;
  }
  for (const browser of browsers.values()) {
    if (control.isHeld(browser.profile.name)) {
      continue;
    }
    const perSession = new Map<string, number>();
    const newestFirst = browser.visibleTabs().toSorted((a, b) => b.lastUsedAt - a.lastUsedAt);
    for (const tab of newestFirst) {
      const [owner] = tab.sessions;
      if (!owner) {
        continue; // opened by the operator, not by an agent
      }
      const count = (perSession.get(owner) ?? 0) + 1;
      perSession.set(owner, count);
      if (count > MAX_TABS_PER_SESSION || Date.now() - tab.lastUsedAt > TAB_IDLE_MS) {
        await browser.closeTab(tab).catch(() => {});
      }
    }
  }
}

// --- service lifecycle ---

export function startRuntime() {
  closed = false;
  clearInterval(sweeper);
  sweeper = setInterval(
    () => void sweepTabs().catch((error: Error) => logger.warn(`tab cleanup failed: ${error.message}`)),
    TAB_SWEEP_MS,
  ).unref();
}

export async function stopRuntime(): Promise<void> {
  closed = true;
  clearInterval(sweeper);
  stopScreencasts();
  // All plugins share five seconds to stop when one is reloaded; leave the others half of it.
  await Promise.allSettled([...browsers.values()].map((browser) => browser.stop(2_500)));
  browsers.clear();
}

lifecycle.runtime = { startRuntime, stopRuntime, closeSessionTabs };
startRuntime();
