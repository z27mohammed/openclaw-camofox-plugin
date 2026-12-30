// The browser-control routes used by the agent tool, the CLI and the Control UI panel. Paths, inputs and
// outputs follow the bundled plugin; anything Firefox cannot do answers 501 instead of pretending.
import { randomUUID } from "node:crypto";
import path from "node:path";
import { mutateConfigFile } from "openclaw/plugin-sdk/config-mutation";
import {
  formatErrorMessage,
  pathScope,
  sanitizeUntrustedFileName,
} from "openclaw/plugin-sdk/security-runtime";
import { SsrFBlockedError } from "openclaw/plugin-sdk/ssrf-runtime";
import { asNullableRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { Download, Page } from "playwright-core";
import { BROWSER_ACT_KIND_FACTS, isActKind } from "../bundled/browser/act-kinds.js";
import { resolveBrowserNavigationTimeoutMs } from "../bundled/browser/act-policy.js";
import type { BrowserActRequest } from "../bundled/browser/client-actions.types.js";
import {
  DEFAULT_AI_SNAPSHOT_MAX_CHARS,
  DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS,
  DEFAULT_OPENCLAW_BROWSER_COLOR,
} from "../bundled/browser/constants.js";
import type { BrowserDoctorCheck } from "../bundled/browser/doctor.js";
import type { BrowserDownloadResult } from "../bundled/browser/download-types.js";
import {
  BROWSER_ACT_ERROR_CODES,
  BROWSER_TAB_CRASHED_MESSAGE,
  BrowserConflictError,
  BrowserError,
  BrowserTabNotFoundError,
  BrowserValidationError,
  toBrowserErrorResponse,
} from "../bundled/browser/errors.js";
import { ensureOutputDirectory } from "../bundled/browser/output-directories.js";
import { writeExternalFileWithinOutputRoot } from "../bundled/browser/output-files.js";
import {
  DEFAULT_DOWNLOAD_DIR,
  DEFAULT_TRACE_DIR,
  resolveExistingUploadPaths,
} from "../bundled/browser/paths.js";
import { normalizeBrowserRequestPath } from "../bundled/browser/request-policy.js";
import {
  canonicalizeActTargetIds,
  normalizeActRequest,
} from "../bundled/browser/routes/agent.act.normalize.js";
import { resolveSnapshotPlan } from "../bundled/browser/routes/agent.snapshot.plan.js";
import {
  readRouteFiniteNumber,
  readRouteNonNegativeInteger,
  readRoutePositiveInteger,
  readRouteTimerTimeoutMs,
} from "../bundled/browser/routes/route-numeric.js";
import {
  toBoolean,
  toStringArray,
  toStringOrEmpty,
} from "../bundled/browser/routes/utils.js";
import { matchBrowserUrlPattern } from "../bundled/browser/url-pattern.js";
import { ActionRunner, friendlyError } from "./actions.js";
import type { FirefoxBrowser } from "./browser.js";
import { captureScreenshot, savePdf, saveScreenshot } from "./capture.js";
import type { Profile, ResolvedConfig } from "./config.js";
import { type OperatorControl, type Requester } from "./control.js";
import { currentPin, locateBrowser, missingBrowserMessage } from "./install.js";
import { assertCurrentUrlAllowed, assertNavigationAllowed, type SsrFPolicy } from "./policy.js";
import { mintScreencastTicket, SCREENCAST_PATH } from "./screencast.js";
import { takeAriaNodes, takeSnapshot } from "./snapshot.js";
import { DialogBlockedError, type Tab } from "./tab.js";
import { trashProfileData } from "./trash.js";

export class NotSupportedError extends BrowserError {
  readonly unsupported = true;
  constructor(what: string, hint = "") {
    super(`${what} is not supported on Firefox.${hint ? ` ${hint}` : ""}`, 501);
  }
}

export type RouteContext = {
  config: ResolvedConfig;
  profile: Profile;
  browser: FirefoxBrowser;
  control: OperatorControl;
  policy: SsrFPolicy;
  /** Every profile's browser, for listing. */
  browserFor: (profile: Profile) => FirefoxBrowser;
  method: string;
  path: string;
  query: Record<string, unknown>;
  body: Record<string, unknown>;
  signal?: AbortSignal;
  requester?: Requester;
};
type Handler = (ctx: RouteContext, param: string) => Promise<unknown>;

const str = (value: unknown) => toStringOrEmpty(value) || undefined;
const tabRef = (ctx: RouteContext) =>
  str(ctx.method === "GET" ? ctx.query.targetId : ctx.body.targetId);

function assertUsable(tab: Tab) {
  if (tab.crashed) {
    throw new BrowserConflictError(BROWSER_TAB_CRASHED_MESSAGE);
  }
}

/** The tab a request means, checked against the policy so blocked content cannot be read back. */
async function openPage(ctx: RouteContext, options: { checkUrl?: boolean } = {}): Promise<Tab> {
  const tab = await ctx.browser.ensureTab(tabRef(ctx));
  assertUsable(tab);
  if (options.checkUrl !== false) {
    await assertCurrentUrlAllowed(tab.page.url(), ctx.policy);
  }
  return tab;
}

function runningBrowser(ctx: RouteContext): FirefoxBrowser {
  if (!ctx.browser.running) {
    throw new BrowserConflictError("browser not running");
  }
  return ctx.browser;
}

async function describeTab(tab: Tab, policy: SsrFPolicy) {
  const url = tab.page.url();
  const blocked = await assertCurrentUrlAllowed(url, policy).then(
    () => undefined,
    (error: Error) =>
      error.name === "SsrFBlockedError" ? "navigation_blocked" : "navigation_check_failed",
  );
  return {
    suggestedTargetId: tab.label ?? tab.tabId,
    tabId: tab.tabId,
    ...(tab.label ? { label: tab.label } : {}),
    // title() waits on the page's script thread, which a dialog or a busy page blocks.
    title: await Promise.race([
      tab.page.title().catch(() => ""),
      new Promise<string>((resolve) => setTimeout(resolve, 1_000, "").unref()),
    ]),
    url: blocked ? "" : url,
    ...(blocked ? { urlUnavailableReason: blocked } : {}),
    ...(tab.crashed ? { crashed: true } : {}),
    targetId: tab.targetId,
    type: "page",
  };
}

function throwIfNavigationBlocked(tab: Tab) {
  const host = tab.takeBlockedNavigation();
  if (host) {
    throw new SsrFBlockedError(`Navigation to ${host} was blocked by browser.ssrfPolicy`);
  }
}

/** Over BiDi, goto() can return while scripts still run in the previous document. */
async function settleDocument(tab: Tab) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const href = await tab.page.evaluate(() => window.location.href).catch(() => "");
    if (href === tab.page.url()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function navigate(
  ctx: RouteContext,
  tab: Tab,
  url: string,
  timeout: number,
): Promise<{ download?: BrowserDownloadResult }> {
  tab.takeBlockedNavigation();
  const downloadsBefore = tab.downloads.length;
  try {
    await tab.raceDialog(tab.page.goto(url, { timeout, waitUntil: "domcontentloaded" }));
  } catch (error) {
    throwIfNavigationBlocked(tab);
    if (/Download is starting|net::ERR_ABORTED/.test(String(error))) {
      const download = tab.downloads[downloadsBefore] ?? (await tab.page.waitForEvent("download"));
      return { download: await saveDownload(ctx, tab, download) };
    }
    // Over BiDi, Playwright sometimes takes the page's own redirect for a second navigation.
    const next = /interrupted by another navigation to "([^"]+)"/.exec(String(error))?.[1];
    if (!next) {
      throw error;
    }
    await tab.raceDialog(tab.page.waitForURL(next, { timeout, waitUntil: "domcontentloaded" }));
  }
  throwIfNavigationBlocked(tab);
  if (tab.unreachable) {
    throw new BrowserError(`Could not connect to ${tab.unreachable}`, 502);
  }
  await settleDocument(tab);
  ctx.browser.touchCookies();
  return {};
}

async function saveDownload(
  _ctx: RouteContext,
  tab: Tab,
  download: Download,
  requestedPath?: string,
): Promise<BrowserDownloadResult> {
  const index = tab.downloads.indexOf(download);
  if (index >= 0) {
    tab.downloads.splice(index, 1);
  }
  const suggestedFilename = download.suggestedFilename() || "download.bin";
  await ensureOutputDirectory(DEFAULT_DOWNLOAD_DIR);
  const saved = await writeExternalFileWithinOutputRoot({
    rootDir: DEFAULT_DOWNLOAD_DIR,
    path:
      requestedPath ??
      path.join(
        DEFAULT_DOWNLOAD_DIR,
        `${randomUUID()}-${sanitizeUntrustedFileName(suggestedFilename, "download.bin")}`,
      ),
    write: async (partial) => await download.saveAs(partial),
  });
  return { url: download.url(), suggestedFilename, path: saved };
}

async function writablePath(rootDir: string, label: string, requested: string): Promise<string> {
  await ensureOutputDirectory(rootDir);
  const result = await pathScope(rootDir, { label }).writable("", { defaultName: requested });
  if (!result.ok) {
    throw new BrowserValidationError(result.error);
  }
  return result.path;
}

/** Runs a page action, then reports what it caused: dialogs, downloads, blocked navigations. */
async function runAction(
  ctx: RouteContext,
  tab: Tab,
  run: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  tab.takeBlockedNavigation();
  tab.downloads.length = 0;
  let result: Record<string, unknown>;
  try {
    result = await run();
  } catch (error) {
    if (error instanceof DialogBlockedError) {
      return { blockedByDialog: true, browserState: tab.dialogState() };
    }
    if (!tab.page.isClosed()) {
      throwIfNavigationBlocked(tab);
    }
    throw error;
  }
  // Navigations and downloads start just after the input that caused them.
  await new Promise((resolve) => setTimeout(resolve, 250));
  throwIfNavigationBlocked(tab);
  const downloads: BrowserDownloadResult[] = [];
  for (const download of [...tab.downloads]) {
    downloads.push(await saveDownload(ctx, tab, download));
  }
  ctx.browser.touchCookies();
  return { ...result, ...(downloads.length ? { downloads } : {}) };
}

async function pageResult(ctx: RouteContext, tab: Tab, extra: Record<string, unknown> = {}) {
  const url = tab.page.url();
  const allowed = await assertCurrentUrlAllowed(url, ctx.policy).then(
    () => true,
    () => false,
  );
  return { ok: true, targetId: tab.targetId, ...(allowed ? { url } : {}), ...extra };
}

// --- status ---

async function status(ctx: RouteContext) {
  const { profile, browser } = ctx;
  const located = locateBrowser(profile);
  return {
    enabled: ctx.config.enabled,
    profile: profile.name,
    driver: "openclaw",
    engine: profile.kind,
    sessionScope: "browser",
    screenshotFidelity: "rendered",
    transport: "cdp", // the only transport name the Control UI and CLI know for a managed browser
    running: browser.running,
    cdpReady: browser.running,
    cdpHttp: browser.running,
    pageReady: browser.running,
    pid: await browser.pid(),
    cdpPort: null,
    cdpUrl: null,
    chosenBrowser: browser.running ? profile.kind : null,
    detectedBrowser: located ? profile.kind : null,
    detectedExecutablePath: located?.path ?? null,
    detectError: located ? null : missingBrowserMessage(profile),
    userDataDir: browser.userDataDir,
    color: DEFAULT_OPENCLAW_BROWSER_COLOR,
    headless: profile.headless,
    headlessSource: profile.headlessSource,
    noSandbox: false,
    executablePath: profile.executablePath ?? null,
    attachOnly: false,
    graphics: null,
  };
}

async function doctor(ctx: RouteContext) {
  const { profile, browser } = ctx;
  const located = locateBrowser(profile);
  const pin = currentPin(profile.kind);
  const checks: BrowserDoctorCheck[] = [
    {
      id: "plugin-enabled",
      label: "Browser plugin",
      status: ctx.config.enabled ? "pass" : "fail",
      summary: ctx.config.enabled ? "Firefox plugin enabled" : "browser.enabled is false",
    },
    {
      id: "profile",
      label: "Profile",
      status: profile.unsupported ? "fail" : "pass",
      summary: profile.unsupported
        ? `${profile.name} is not supported on Firefox: ${profile.unsupported}`
        : `${profile.name} uses ${profile.kind}`,
    },
    {
      id: "managed-executable",
      label: "Browser executable",
      status: located ? "pass" : "fail",
      summary: located
        ? `${profile.kind} at ${located.path} (${located.source}${pin && located.source === "installed" ? ` ${pin.version}` : ""})`
        : missingBrowserMessage(profile),
      ...(located ? {} : { fixHint: `openclaw browser install ${profile.kind}` }),
    },
    {
      id: "network-policy",
      label: "Network policy",
      status: "pass",
      summary: "all browser traffic passes the loopback proxy that enforces browser.ssrfPolicy",
    },
    ...(ctx.config.root.browser?.executablePath
      ? [
          {
            id: "chromium-executable-path",
            label: "browser.executablePath",
            status: "info" as const,
            summary:
              "ignored: it names the bundled plugin's Chromium. Set executablePath in this plugin's config instead.",
          },
        ]
      : []),
    {
      id: "running",
      label: "Browser",
      status: "info",
      summary: browser.running ? "running" : "not running",
    },
  ];
  if ((toBoolean(ctx.query.deep) || toBoolean(ctx.query.live)) && located) {
    checks.push(
      await ctx.browser
        .start()
        .then(() =>
          ctx.browser.browserContext
            .pages()[0]!
            .locator(":root")
            .ariaSnapshot({ mode: "ai", timeout: 10_000 }),
        )
        .then(
          () => ({
            id: "live-snapshot",
            label: "Live snapshot",
            status: "pass" as const,
            summary: "snapshot succeeded",
          }),
          (error: unknown) => ({
            id: "live-snapshot",
            label: "Live snapshot",
            status: "fail" as const,
            summary: formatErrorMessage(error),
          }),
        ),
    );
  }
  return {
    ok: checks.every((check) => check.status !== "fail"),
    profile: profile.name,
    transport: "cdp",
    checks,
    status: await status(ctx),
  };
}

// --- operator input (panel) ---

async function operatorInput(ctx: RouteContext) {
  const { inputs } = ctx.body;
  if (!Array.isArray(inputs) || !inputs.length || inputs.length > 100) {
    throw new BrowserValidationError("inputs must be a non-empty array of at most 100 entries");
  }
  const parsed = inputs.map((entry) => {
    const input = asNullableRecord(entry) ?? {};
    if (input.kind === "selectOption" || input.kind === "dismissPasskey") {
      return { kind: input.kind } as const; // Firefox draws its own dropdowns and has no passkey sheet
    }
    if (!["press", "insertText", "clickCoords"].includes(String(input.kind))) {
      throw new BrowserValidationError("each input must be press, insertText or clickCoords");
    }
    return normalizeActRequest(input);
  });
  const tab = await openPage(ctx);
  const tabsBefore = new Set(ctx.browser.tabs.keys());
  const documentId = tab.documentId;
  const runner = new ActionRunner(ctx.browser, tab, ctx.signal);
  let sent = 0;
  const result = await runAction(ctx, tab, async () => {
    for (const input of parsed) {
      if (tab.documentId !== documentId) {
        break; // the page changed under the queued input
      }
      if (input.kind !== "selectOption" && input.kind !== "dismissPasskey") {
        await runner.run(input as BrowserActRequest);
      }
      sent += 1;
    }
    return {};
  });
  const opened = ctx.browser.visibleTabs().find((entry) => !tabsBefore.has(entry.targetId));
  return {
    ok: true,
    sent,
    ...result,
    targetId: tab.targetId,
    ...(tab.documentId === documentId ? {} : { navigated: true }),
    ...(opened
      ? { openedTab: { targetId: opened.targetId, resolvedProfile: ctx.profile.name } }
      : {}),
  };
}

// --- act ---

async function act(ctx: RouteContext) {
  const { body } = ctx;
  const kind = toStringOrEmpty(body.kind);
  const fail = (status: number, code: string, message: string) =>
    Object.assign(new BrowserError(message, status), { code });
  if (!isActKind(kind)) {
    throw fail(400, BROWSER_ACT_ERROR_CODES.kindRequired, "kind is required");
  }
  let action: BrowserActRequest;
  try {
    action = normalizeActRequest(body);
  } catch (error) {
    throw fail(400, BROWSER_ACT_ERROR_CODES.invalidRequest, formatErrorMessage(error));
  }
  if (Object.hasOwn(body, "selector") && !BROWSER_ACT_KIND_FACTS[kind].selector) {
    throw fail(
      400,
      BROWSER_ACT_ERROR_CODES.selectorUnsupported,
      "Error: 'selector' is not supported. Use 'ref' from snapshot instead.",
    );
  }
  const usesEvaluate = (entry: BrowserActRequest): boolean =>
    entry.kind === "evaluate" ||
    (entry.kind === "wait" && Boolean(entry.fn)) ||
    (entry.kind === "batch" && entry.actions.some(usesEvaluate));
  if (!ctx.config.evaluateEnabled && usesEvaluate(action)) {
    throw fail(
      403,
      BROWSER_ACT_ERROR_CODES.evaluateDisabled,
      "act:evaluate is disabled by config (browser.evaluateEnabled=false).\nDocs: /tools/browser/configuration#configuration",
    );
  }
  const tab = await openPage(ctx, { checkUrl: kind !== "resize" && kind !== "close" });
  const identity = {
    targetId: tab.targetId,
    suggestedTargetId: tab.label ?? tab.tabId,
    tabId: tab.tabId,
    label: tab.label,
  };
  const mismatch = canonicalizeActTargetIds(action, identity);
  if (mismatch) {
    throw fail(403, BROWSER_ACT_ERROR_CODES.targetIdMismatch, mismatch);
  }
  if (action.kind === "close") {
    await ctx.browser.closeTab(tab);
    return { ok: true, targetId: tab.targetId };
  }
  const result = await runAction(ctx, tab, async () => ({
    ...(await new ActionRunner(ctx.browser, tab, ctx.signal).run(action)),
  }));
  return tab.page.isClosed()
    ? { ok: true, targetId: tab.targetId, ...result }
    : await pageResult(ctx, tab, result);
}

// --- files ---

const armedUploads = new WeakMap<Page, AbortController>();

async function fileChooser(ctx: RouteContext) {
  const { body } = ctx;
  const paths = toStringArray(body.paths) ?? [];
  const [ref, inputRef, element] = [str(body.ref), str(body.inputRef), str(body.element)];
  const timeout = readRouteTimerTimeoutMs(body.timeoutMs) ?? DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS;
  if (!paths.length) {
    throw new BrowserValidationError("paths are required");
  }
  if (ref && (inputRef || element)) {
    throw new BrowserValidationError("ref cannot be combined with inputRef/element");
  }
  const resolved = await resolveExistingUploadPaths({ requestedPaths: paths });
  if (!resolved.ok) {
    throw new BrowserValidationError(resolved.error);
  }
  const files = resolved.paths;
  const tab = await openPage(ctx);
  armedUploads.get(tab.page)?.abort();
  armedUploads.delete(tab.page);
  if (inputRef || element) {
    await tab.locate({ ref: inputRef, selector: element }).first().setInputFiles(files, { timeout });
    return { ok: true };
  }
  if (ref) {
    const chooser = tab.page.waitForEvent("filechooser", { timeout });
    chooser.catch(() => {});
    await tab
      .locate({ ref })
      .click({ timeout })
      .catch((error: unknown) => {
        throw friendlyError(error, ref);
      });
    await (await chooser).setFiles(files, { timeout });
    return { ok: true };
  }
  // Armed for whichever later action opens the chooser.
  const armed = new AbortController();
  armedUploads.set(tab.page, armed);
  void tab.page
    .waitForEvent("filechooser", { timeout })
    .then(async (chooser) => {
      if (!armed.signal.aborted) {
        armedUploads.delete(tab.page);
        await chooser.setFiles(files);
      }
    })
    .catch(() => {});
  return { ok: true };
}

async function download(ctx: RouteContext) {
  const { body } = ctx;
  const click = ctx.path === "/download";
  if (body.currentDocument === true) {
    throw new NotSupportedError(
      "Saving the current document",
      "Use a download link's ref, action=pdf, or navigate to the file URL.",
    );
  }
  const ref = str(body.ref);
  const requested = str(body.path);
  if (click && !ref) {
    throw new BrowserValidationError("ref is required");
  }
  if (click && !requested) {
    throw new BrowserValidationError("path is required");
  }
  const timeout = readRouteTimerTimeoutMs(body.timeoutMs) ?? DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS;
  const target = requested
    ? await writablePath(DEFAULT_DOWNLOAD_DIR, "downloads directory", requested)
    : undefined;
  const tab = await openPage(ctx);
  if (click) {
    tab.downloads.length = 0;
  }
  const already = tab.downloads.at(-1);
  const pending = already
    ? Promise.resolve(already)
    : tab.page.waitForEvent("download", { timeout, signal: ctx.signal } as { timeout: number });
  pending.catch(() => {});
  if (click) {
    await tab
      .locate({ ref })
      .click({ timeout })
      .catch((error: unknown) => {
        throw friendlyError(error, ref!);
      });
  }
  return {
    ok: true,
    targetId: tab.targetId,
    download: await saveDownload(ctx, tab, await pending, target),
  };
}

// --- cookies, storage, emulation ---

type CookieInput = Parameters<ReturnType<Page["context"]>["addCookies"]>[0][number];

function readCookie(raw: unknown): CookieInput {
  const cookie = asNullableRecord(raw);
  if (!cookie) {
    throw new BrowserValidationError("cookie is required");
  }
  const expires = readRouteFiniteNumber(cookie.expires || undefined, "cookie.expires");
  const parsed = {
    name: toStringOrEmpty(cookie.name),
    value: toStringOrEmpty(cookie.value),
    url: str(cookie.url),
    domain: str(cookie.domain),
    path: str(cookie.path) ?? (str(cookie.domain) ? "/" : undefined),
    expires,
    httpOnly: toBoolean(cookie.httpOnly),
    secure: toBoolean(cookie.secure),
    sameSite: ["Lax", "None", "Strict"].includes(String(cookie.sameSite))
      ? (cookie.sameSite as "Lax" | "None" | "Strict")
      : undefined,
  };
  if (!parsed.name || (!parsed.url && !parsed.domain)) {
    throw new BrowserValidationError("cookie requires a name, and a url or a domain and path");
  }
  return Object.fromEntries(
    Object.entries(parsed).filter(([, value]) => value !== undefined),
  ) as CookieInput;
}

const cookies: Record<string, Handler> = {
  "GET /cookies": async (ctx) => {
    const tab = await openPage(ctx);
    return await pageResult(ctx, tab, { cookies: await tab.page.context().cookies() });
  },
  "POST /cookies/set": async (ctx) => {
    const cookie = readCookie(ctx.body.cookie);
    const tab = await openPage(ctx);
    await tab.page.context().addCookies([cookie]);
    ctx.browser.touchCookies();
    return { ok: true, targetId: tab.targetId };
  },
  "POST /cookies/set-many": async (ctx) => {
    if (!Array.isArray(ctx.body.cookies) || !ctx.body.cookies.length) {
      throw new BrowserValidationError("cookies must be a non-empty array");
    }
    const list = ctx.body.cookies.map(readCookie);
    const tab = await openPage(ctx);
    await tab.page.context().addCookies(list);
    ctx.browser.touchCookies();
    return { ok: true, targetId: tab.targetId, added: list.length };
  },
  "POST /cookies/clear": async (ctx) => {
    const tab = await openPage(ctx);
    await tab.page.context().clearCookies();
    ctx.browser.touchCookies();
    return { ok: true, targetId: tab.targetId };
  },
};

function storage(action: "get" | "set" | "clear"): Handler {
  return async (ctx, kind) => {
    if (kind !== "local" && kind !== "session") {
      throw new BrowserValidationError("kind must be local|session");
    }
    const input = ctx.method === "GET" ? ctx.query : ctx.body;
    const key = str(input.key);
    if (action === "set" && !key) {
      throw new BrowserValidationError("key is required");
    }
    const value = typeof input.value === "string" ? input.value : "";
    const tab = await openPage(ctx);
    const values = await tab.page.evaluate(
      (args) => {
        const store = args.kind === "local" ? window.localStorage : window.sessionStorage;
        if (args.action === "set") {
          store.setItem(args.key!, args.value);
        } else if (args.action === "clear") {
          store.clear();
        }
        return Object.fromEntries(
          Object.keys(store)
            .filter((name) => !args.key || name === args.key)
            .map((name) => [name, store.getItem(name) ?? ""]),
        );
      },
      { kind, action, key, value },
    );
    return await pageResult(ctx, tab, action === "get" ? { values } : {});
  };
}

const emulation: Record<string, Handler> = {
  "POST /set/offline": async (ctx) => {
    const offline = toBoolean(ctx.body.offline);
    if (offline === undefined) {
      throw new BrowserValidationError("offline is required");
    }
    const tab = await openPage(ctx);
    ctx.browser.policyProxy?.setOffline(offline);
    await tab.page.context().setOffline(offline); // navigator.onLine
    return { ok: true, targetId: tab.targetId };
  },
  "POST /set/headers": async (ctx) => {
    const headers = asNullableRecord(ctx.body.headers);
    if (!headers) {
      throw new BrowserValidationError("headers is required");
    }
    const tab = await openPage(ctx);
    await tab.page
      .context()
      .setExtraHTTPHeaders(
        Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, String(value)])),
      );
    return { ok: true, targetId: tab.targetId };
  },
  "POST /set/credentials": async (ctx) => {
    const clear = toBoolean(ctx.body.clear) ?? false;
    const username = str(ctx.body.username);
    if (!clear && !username) {
      throw new BrowserValidationError("username is required (or set clear=true)");
    }
    const password = typeof ctx.body.password === "string" ? ctx.body.password : "";
    const tab = await openPage(ctx);
    await tab.page
      .context()
      .setHTTPCredentials(clear ? null : { username: username!, password });
    return { ok: true, targetId: tab.targetId };
  },
  "POST /set/geolocation": async (ctx) => {
    const { body } = ctx;
    const tab = await openPage(ctx);
    const context = tab.page.context();
    if (toBoolean(body.clear)) {
      await context.setGeolocation(null);
      await context.clearPermissions();
      return { ok: true, targetId: tab.targetId };
    }
    const latitude = readRouteFiniteNumber(body.latitude, "latitude");
    const longitude = readRouteFiniteNumber(body.longitude, "longitude");
    const accuracy = readRouteFiniteNumber(body.accuracy, "accuracy");
    if (latitude === undefined || longitude === undefined) {
      throw new BrowserValidationError("latitude and longitude are required (or set clear=true)");
    }
    const origin = URL.parse(str(body.origin) ?? tab.page.url())?.origin;
    await context.setGeolocation({ latitude, longitude, accuracy });
    await context.grantPermissions(
      ["geolocation"],
      origin && origin !== "null" ? { origin } : undefined,
    );
    return { ok: true, targetId: tab.targetId };
  },
  "POST /set/media": async (ctx) => {
    const scheme = str(ctx.body.colorScheme);
    if (!scheme || !["dark", "light", "no-preference", "none"].includes(scheme)) {
      throw new BrowserValidationError("colorScheme must be dark|light|no-preference|none");
    }
    const tab = await openPage(ctx);
    await tab.page.emulateMedia({
      colorScheme: scheme === "none" ? null : (scheme as "dark" | "light" | "no-preference"),
    });
    // Stock Firefox accepts the command and ignores it.
    if (
      (scheme === "dark" || scheme === "light") &&
      !(await tab.page.evaluate(
        (wanted) => matchMedia(`(prefers-color-scheme: ${wanted})`).matches,
        scheme,
      ))
    ) {
      throw new NotSupportedError(`Emulating the ${scheme} colour scheme`, "Camoufox can do this.");
    }
    return { ok: true, targetId: tab.targetId };
  },
};
for (const setting of ["timezone", "locale", "device"]) {
  emulation[`POST /set/${setting}`] = async () => {
    throw new NotSupportedError(
      `Changing the ${setting} of a running tab`,
      "Firefox fixes it when the browser starts.",
    );
  };
}

// --- profiles ---

const FIRST_UNUSED_PORT = 18_800;

const profiles: Record<string, Handler> = {
  "GET /profiles": async (ctx) => ({
    profiles: await Promise.all(
      ctx.config.profiles.map(async (profile) => {
        const browser = ctx.browserFor(profile);
        return {
          name: profile.name,
          transport: "cdp",
          engine: profile.kind,
          cdpPort: null,
          cdpUrl: null,
          color: DEFAULT_OPENCLAW_BROWSER_COLOR,
          driver: "openclaw",
          running: browser.running,
          tabCount: browser.visibleTabs().length,
          isDefault: profile.name === ctx.config.defaultProfile,
          isRemote: false,
          ...(profile.unsupported ? { unsupported: profile.unsupported } : {}),
        };
      }),
    ),
  }),
  "POST /profiles/create": async (ctx) => {
    const name = str(ctx.body.name);
    if (!name || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) {
      throw new BrowserValidationError(
        "invalid profile name: use lowercase letters, numbers, and hyphens only",
      );
    }
    if (ctx.body.cdpUrl || ctx.body.userDataDir || ctx.body.driver === "existing-session") {
      throw new NotSupportedError("Attaching to a running browser");
    }
    await mutateConfigFile({
      afterWrite: { mode: "auto" },
      mutate: (draft) => {
        const existing = draft.browser?.profiles ?? {};
        if (Object.hasOwn(existing, name) || ctx.config.profiles.some((p) => p.name === name)) {
          throw new BrowserConflictError(`profile "${name}" already exists`);
        }
        // The config schema demands a CDP port. Firefox ignores it, but the bundled plugin will use it
        // if the user switches back, so pick one it would accept.
        const used = new Set(Object.values(existing).map((profile) => profile.cdpPort));
        let cdpPort = Math.max(FIRST_UNUSED_PORT, (draft.gateway?.port ?? 18_789) + 11);
        while (used.has(cdpPort)) {
          cdpPort += 1;
        }
        draft.browser = { ...draft.browser, profiles: { ...existing, [name]: { cdpPort } } };
      },
    });
    return {
      ok: true,
      profile: name,
      transport: "cdp",
      cdpPort: null,
      cdpUrl: null,
      userDataDir: null,
      color: DEFAULT_OPENCLAW_BROWSER_COLOR,
      isRemote: false,
    };
  },
  "DELETE /profiles/:param": async (ctx, name) => {
    const profile = ctx.config.profiles.find((entry) => entry.name === name);
    if (!profile || !Object.hasOwn(ctx.config.root.browser?.profiles ?? {}, name)) {
      throw new BrowserError(`profile "${name}" not found`, 404);
    }
    if (name === ctx.config.defaultProfile) {
      throw new BrowserValidationError(
        `cannot delete the default profile "${name}"; change browser.defaultProfile first`,
      );
    }
    await ctx.browserFor(profile).stop();
    await mutateConfigFile({
      afterWrite: { mode: "auto" },
      mutate: (draft) => {
        const { [name]: _removed, ...rest } = draft.browser?.profiles ?? {};
        draft.browser = { ...draft.browser, profiles: rest };
      },
    });
    return { ok: true, profile: name, deleted: Boolean(await trashProfileData(profile.dir)) };
  },
  "GET /system-profiles": async () => ({ systemProfiles: [] }),
  "GET /system-profile-import/status": async () => ({
    enabled: false,
    systemProfiles: [],
    state: null,
    suggestedTarget: "imported",
  }),
  "POST /system-profile-import/dismiss": async () => ({ ok: true }),
  "POST /profiles/import": async () => {
    throw new NotSupportedError(
      "Importing Chrome cookies",
      "Use `openclaw browser cookies set`, or sign in through the Browser panel.",
    );
  },
};

// --- everything else ---

const routes: Record<string, Handler> = {
  "GET /": status,
  "GET /doctor": doctor,
  "POST /prewarm": async (ctx) => {
    await ctx.browser.start();
    return { ok: true };
  },
  "POST /start": async (ctx) => {
    const headless = Object.hasOwn(ctx.query, "headless")
      ? toBoolean(ctx.query.headless)
      : undefined;
    if (Object.hasOwn(ctx.query, "headless") && headless === undefined) {
      throw new BrowserValidationError('Invalid headless value. Use "true" or "false".');
    }
    await ctx.browser.start({ headless });
    return { ok: true, profile: ctx.profile.name };
  },
  "POST /stop": async (ctx) => ({
    ok: true,
    stopped: await ctx.browser.stop(),
    profile: ctx.profile.name,
  }),
  "POST /reset-profile": async (ctx) => {
    await ctx.browser.stop();
    const to = await trashProfileData(ctx.profile.dir);
    return {
      ok: true,
      profile: ctx.profile.name,
      moved: Boolean(to),
      from: ctx.profile.dir,
      ...(to ? { to } : {}),
    };
  },

  "GET /control": async (ctx) => ctx.control.status(ctx.profile.name, ctx.requester?.connId),
  "POST /control": async (ctx) => {
    const { requester } = ctx;
    if (!requester?.connId || !requester.isCurrent()) {
      throw new BrowserValidationError(
        "Taking control requires a direct Control UI connection to the browser host.",
      );
    }
    return ctx.control.take(ctx.profile.name, { ...requester, connId: requester.connId });
  },
  "DELETE /control": async (ctx) => ctx.control.release(ctx.profile.name, ctx.requester?.connId),

  "GET /tabs": async (ctx) =>
    ctx.browser.running
      ? {
          running: true,
          tabs: await Promise.all(
            ctx.browser.visibleTabs().map((tab) => describeTab(tab, ctx.policy)),
          ),
          canAutoResizeViewport: true,
        }
      : { running: false, tabs: [] },
  "POST /tabs/open": async (ctx) => {
    const url = str(ctx.body.url);
    if (!url) {
      throw new BrowserValidationError("url is required");
    }
    const timeout = resolveBrowserNavigationTimeoutMs(readRouteTimerTimeoutMs(ctx.body.timeoutMs));
    await assertNavigationAllowed(url, ctx.policy, ctx.signal);
    await ctx.browser.start();
    const tab = await ctx.browser.openTab({ label: str(ctx.body.label) });
    try {
      const { download: saved } = await navigate(ctx, tab, url, timeout);
      return {
        ...(await describeTab(tab, ctx.policy)),
        resolvedProfile: ctx.profile.name,
        ...(saved ? { download: saved } : {}),
      };
    } catch (error) {
      if (error instanceof DialogBlockedError) {
        return { ...(await describeTab(tab, ctx.policy)), resolvedProfile: ctx.profile.name };
      }
      await ctx.browser.closeTab(tab).catch(() => {});
      throw error;
    }
  },
  "POST /tabs/focus": async (ctx) => {
    const reference = str(ctx.body.targetId);
    if (!reference) {
      throw new BrowserValidationError("targetId is required");
    }
    const tab = runningBrowser(ctx).findTab(reference);
    await assertCurrentUrlAllowed(tab.page.url(), ctx.policy);
    await tab.page.bringToFront();
    ctx.browser.use(tab);
    return { ok: true, targetId: tab.targetId };
  },
  "POST /tabs/mute": async () => {
    throw new NotSupportedError("Muting a tab");
  },
  "DELETE /tabs/:param": async (ctx, reference) => {
    const tab = runningBrowser(ctx).findTab(reference);
    await ctx.browser.closeTab(tab);
    return { ok: true, targetId: tab.targetId };
  },
  "POST /tabs/action": async (ctx) => {
    const action = str(ctx.body.action);
    const label = str(ctx.body.label);
    if (action === "list") {
      const tabs = ctx.browser.visibleTabs();
      return { ok: true, tabs: await Promise.all(tabs.map((tab) => describeTab(tab, ctx.policy))) };
    }
    if (action === "new") {
      await ctx.browser.start();
      return { ok: true, tab: await describeTab(await ctx.browser.openTab({ label }), ctx.policy) };
    }
    if (action === "label") {
      const reference = str(ctx.body.targetId);
      if (!reference || !label) {
        throw new BrowserValidationError(reference ? "label is required" : "targetId is required");
      }
      const tab = runningBrowser(ctx).findTab(reference);
      if (ctx.browser.visibleTabs().some((other) => other !== tab && other.label === label)) {
        throw new BrowserConflictError(`Tab label "${label}" is already in use.`);
      }
      tab.label = label;
      return { ok: true, tab: await describeTab(tab, ctx.policy) };
    }
    if (action !== "close" && action !== "select") {
      throw new BrowserValidationError("unknown tab action");
    }
    const index = readRouteNonNegativeInteger(ctx.body.index, "index");
    if (action === "select" && index === undefined) {
      throw new BrowserValidationError("index is required");
    }
    const tab = runningBrowser(ctx).visibleTabs()[index ?? 0];
    if (!tab) {
      throw new BrowserTabNotFoundError();
    }
    if (action === "close") {
      await ctx.browser.closeTab(tab);
    } else {
      await tab.page.bringToFront();
      ctx.browser.use(tab);
    }
    return { ok: true, targetId: tab.targetId };
  },

  "POST /navigate": async (ctx) => {
    const url = str(ctx.body.url);
    if (!url) {
      throw new BrowserValidationError("url is required");
    }
    const timeout = resolveBrowserNavigationTimeoutMs(readRouteTimerTimeoutMs(ctx.body.timeoutMs));
    await assertNavigationAllowed(url, ctx.policy, ctx.signal);
    const tab = await openPage(ctx, { checkUrl: false });
    try {
      const { download: saved } = await navigate(ctx, tab, url, timeout);
      return await pageResult(ctx, tab, saved ? { download: saved } : {});
    } catch (error) {
      if (error instanceof DialogBlockedError) {
        return {
          ok: true,
          targetId: tab.targetId,
          blockedByDialog: true,
          browserState: tab.dialogState(),
        };
      }
      throw error;
    }
  },
  "GET /snapshot": async (ctx) => {
    const plan = resolveSnapshotPlan({
      profile: {} as Parameters<typeof resolveSnapshotPlan>[0]["profile"],
      query: ctx.query,
      hasPlaywright: true,
    });
    if ((plan.labels || plan.mode === "efficient") && plan.format === "aria") {
      throw new BrowserValidationError("labels/mode=efficient require format=ai");
    }
    const tab = await openPage(ctx);
    const identity = { ok: true, format: plan.format, targetId: tab.targetId, url: tab.page.url() };
    const state = tab.dialogState();
    const browserState =
      state.dialogs.pending.length || state.dialogs.recent.length ? { browserState: state } : {};
    if (tab.blockedByDialog) {
      return {
        ...identity,
        blockedByDialog: true,
        ...browserState,
        ...(plan.format === "aria" ? { nodes: [] } : { snapshot: "", refs: {} }),
      };
    }
    if (plan.format === "aria") {
      return { ...identity, ...browserState, ...(await tab.raceDialog(takeAriaNodes(tab, plan))) };
    }
    const snapshot = await tab.raceDialog(takeSnapshot(tab, plan));
    const image = plan.labels
      ? await saveScreenshot(
          await captureScreenshot(tab, {
            labels: true,
            type: "png",
            timeoutMs: plan.timeoutMs ?? DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS,
          }),
          "png",
        )
      : {};
    return { ...identity, ...browserState, ...image, ...snapshot };
  },
  "POST /screenshot": async (ctx) => {
    const { body } = ctx;
    const options = {
      fullPage: toBoolean(body.fullPage) ?? false,
      ref: str(body.ref),
      element: str(body.element),
      labels: toBoolean(body.labels) ?? false,
      type: body.type === "jpeg" ? ("jpeg" as const) : ("png" as const),
      timeoutMs:
        readRoutePositiveInteger(body.timeoutMs, "timeoutMs") ??
        DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS,
    };
    if (options.fullPage && (options.ref || options.element)) {
      throw new BrowserValidationError("fullPage is not supported for element screenshots");
    }
    const tab = await openPage(ctx);
    if (options.labels && !options.ref) {
      await takeSnapshot(
        tab,
        resolveSnapshotPlan({
          profile: {} as Parameters<typeof resolveSnapshotPlan>[0]["profile"],
          query: {},
          hasPlaywright: true,
        }),
      );
    }
    const {
      imagePath,
      imageType: _imageType,
      ...details
    } = await saveScreenshot(await captureScreenshot(tab, options), options.type);
    return {
      ok: true,
      path: imagePath,
      targetId: tab.targetId,
      url: tab.page.url(),
      ...details,
      ...(str(body.selectMenuId) ? { closedSelectMenuId: str(body.selectMenuId) } : {}),
    };
  },
  "POST /pdf": async (ctx) => {
    const tab = await openPage(ctx);
    return {
      ok: true,
      ...(await savePdf(tab, ctx.profile.kind)),
      targetId: tab.targetId,
      url: tab.page.url(),
    };
  },
  "POST /act": act,
  "POST /operator/input": operatorInput,
  "POST /hooks/file-chooser": fileChooser,
  "POST /hooks/dialog": async (ctx) => {
    const accept = toBoolean(ctx.body.accept);
    if (accept === undefined) {
      throw new BrowserValidationError("accept is required");
    }
    const tab = await openPage(ctx);
    await tab.answerDialog({
      accept,
      promptText: typeof ctx.body.promptText === "string" ? ctx.body.promptText : undefined,
      dialogId: str(ctx.body.dialogId),
      timeoutMs: readRouteTimerTimeoutMs(ctx.body.timeoutMs),
    });
    return { ok: true };
  },
  "POST /download": download,
  "POST /wait/download": download,
  "POST /response/body": async (ctx) => {
    const pattern = str(ctx.body.url);
    if (!pattern) {
      throw new BrowserValidationError("url is required");
    }
    const timeout = readRouteTimerTimeoutMs(ctx.body.timeoutMs) ?? 20_000;
    const maxChars = readRoutePositiveInteger(ctx.body.maxChars, "maxChars") ?? 200_000;
    const tab = await openPage(ctx);
    const response = await tab.page.waitForResponse(
      (candidate) => matchBrowserUrlPattern(pattern, candidate.url()),
      { timeout },
    );
    const text = (await response.body()).toString("utf8");
    return await pageResult(ctx, tab, {
      response: {
        url: response.url(),
        status: response.status(),
        headers: Object.fromEntries(
          Object.entries(response.headers()).filter(([name]) => name !== "set-cookie"),
        ),
        body: truncateUtf16Safe(text, maxChars),
        ...(text.length > maxChars ? { truncated: true } : {}),
      },
    });
  },
  "POST /highlight": async (ctx) => {
    const ref = str(ctx.body.ref);
    if (!ref) {
      throw new BrowserValidationError("ref is required");
    }
    const tab = await openPage(ctx);
    await tab.locate({ ref }).highlight();
    return await pageResult(ctx, tab);
  },
  "GET /console": async (ctx) => {
    const tab = await openPage(ctx);
    const rank = (level: string) =>
      level === "error" ? 3 : level.startsWith("warn") ? 2 : level === "debug" ? 0 : 1;
    const level = str(ctx.query.level);
    return await pageResult(ctx, tab, {
      messages: level
        ? tab.console.filter((message) => rank(message.type) >= rank(level))
        : tab.console,
    });
  },
  "GET /errors": async (ctx) => {
    const tab = await openPage(ctx);
    const errors = [...tab.errors];
    if (toBoolean(ctx.query.clear)) {
      tab.errors.length = 0;
    }
    return await pageResult(ctx, tab, { errors });
  },
  "GET /requests": async (ctx) => {
    const tab = await openPage(ctx);
    const filter = str(ctx.query.filter);
    const requests = tab.requests.filter(
      ({ url, resourceType }) => !filter || url.includes(filter) || resourceType?.includes(filter),
    );
    if (toBoolean(ctx.query.clear)) {
      tab.requests.length = 0;
    }
    return await pageResult(ctx, tab, { requests });
  },
  "GET /text": async (ctx) => {
    const selector = str(ctx.query.selector);
    const maxChars = Math.min(
      readRoutePositiveInteger(ctx.query.maxChars, "maxChars") ?? DEFAULT_AI_SNAPSHOT_MAX_CHARS,
      DEFAULT_AI_SNAPSHOT_MAX_CHARS,
    );
    const tab = await openPage(ctx);
    let source = selector ?? "body";
    for (const candidate of selector ? [] : ["article", "main"]) {
      if (await tab.page.locator(candidate).count()) {
        source = candidate;
        break;
      }
    }
    const text = await tab.raceDialog(
      tab.page
        .locator(source)
        .first()
        .innerText({ timeout: 20_000 })
        .catch((error: unknown) => {
          throw friendlyError(error, source);
        }),
    );
    return await pageResult(ctx, tab, {
      text: truncateUtf16Safe(text, maxChars),
      truncated: text.length > maxChars,
    });
  },
  "GET /dialogs": async (ctx) => {
    const tab = await openPage(ctx);
    return await pageResult(ctx, tab, { browserState: tab.dialogState() });
  },
  "POST /trace/start": async (ctx) => {
    const tab = await openPage(ctx);
    await tab.page.context().tracing.start({
      screenshots: toBoolean(ctx.body.screenshots) ?? true,
      snapshots: toBoolean(ctx.body.snapshots) ?? true,
      sources: toBoolean(ctx.body.sources) ?? false,
    });
    return { ok: true, targetId: tab.targetId };
  },
  "POST /trace/stop": async (ctx) => {
    const target = await writablePath(
      DEFAULT_TRACE_DIR,
      "trace directory",
      str(ctx.body.path) ?? `browser-trace-${randomUUID()}.zip`,
    );
    const tab = await openPage(ctx);
    const saved = await writeExternalFileWithinOutputRoot({
      rootDir: DEFAULT_TRACE_DIR,
      path: target,
      write: async (partial) => await tab.page.context().tracing.stop({ path: partial }),
    });
    return { ok: true, targetId: tab.targetId, path: saved };
  },
  "POST /screencast": async (ctx) => {
    const tab = await openPage(ctx);
    const clamp = (value: unknown, min: number, max: number, fallback: number) =>
      typeof value === "number" && Number.isFinite(value)
        ? Math.max(min, Math.min(max, Math.floor(value)))
        : fallback;
    const { policy } = ctx;
    const { token, expiresAtMs } = mintScreencastTicket({
      browser: ctx.browser,
      tab,
      size: {
        width: clamp(ctx.body.maxWidth, 320, 2_000, 1_280),
        height: clamp(ctx.body.maxHeight, 320, 2_000, 1_280),
      },
      quality: clamp(ctx.body.quality, 30, 90, 70),
      requester: ctx.requester,
      assertUrlAllowed: (url) => assertCurrentUrlAllowed(url, policy),
    });
    return {
      token,
      wsPath: `${SCREENCAST_PATH}?token=${token}`,
      expiresAtMs,
      targetId: tab.targetId,
      url: tab.page.url(),
    };
  },
  "POST /permissions/grant": async (ctx) => {
    const origin = URL.parse(toStringOrEmpty(ctx.body.origin))?.origin;
    if (!origin || !/^https?:/.test(origin)) {
      throw new BrowserValidationError("origin must be an http(s) origin");
    }
    throw new NotSupportedError(
      "Granting camera or microphone access",
      "Firefox only allows geolocation and notifications to be granted this way.",
    );
  },
  ...cookies,
  "GET /storage/:param": storage("get"),
  "POST /storage/:param/set": storage("set"),
  "POST /storage/:param/clear": storage("clear"),
  ...emulation,
  ...profiles,
};

/** Routes that work without a usable browser profile. */
export function isProfileManagementRoute(route: string): boolean {
  const pathname = normalizeBrowserRequestPath(route);
  return pathname.startsWith("/profiles") || pathname.startsWith("/system-profile");
}

function matchRoute(method: string, pathname: string): { handler: Handler; param: string } | null {
  const exact = routes[`${method} ${pathname}`];
  if (exact) {
    return { handler: exact, param: "" };
  }
  const [, root, param, ...rest] = pathname.split("/");
  const handler = routes[`${method} /${[root, ":param", ...rest].join("/")}`];
  return handler && param ? { handler, param: decodeURIComponent(param) } : null;
}

export type RouteResponse = { status: number; body: unknown };

export async function runRoute(ctx: RouteContext): Promise<RouteResponse> {
  try {
    const route = matchRoute(ctx.method, ctx.path);
    if (!route) {
      return { status: 404, body: { error: "Not Found" } };
    }
    return { status: 200, body: await route.handler(ctx, route.param) };
  } catch (error) {
    ctx.signal?.throwIfAborted();
    if (error instanceof NotSupportedError) {
      return {
        status: 501,
        body: { error: error.message, code: "BROWSER_CAPABILITY_UNSUPPORTED", engine: ctx.profile.kind },
      };
    }
    const mapped = toBrowserErrorResponse(error);
    if (mapped) {
      const { status, message, ...rest } = mapped;
      const code = (error as { code?: string }).code;
      return { status, body: { error: message, ...(code ? { code } : {}), ...rest } };
    }
    return { status: 500, body: { error: formatErrorMessage(error) } };
  }
}
