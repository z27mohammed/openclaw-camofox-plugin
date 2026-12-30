// One Firefox process per profile: launch, tabs, crash recovery, cookies, shutdown.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { firefox, type BrowserContext, type Page } from "playwright-core";
import {
  BrowserProfileUnavailableError,
  BrowserTabNotFoundError,
  BrowserTargetAmbiguousError,
} from "../bundled/browser/errors.js";
import type { Profile } from "./config.js";
import { loadFingerprint } from "./fingerprint.js";
import { locateBrowser, missingBrowserMessage } from "./install.js";
import { PolicyProxy } from "./policy-proxy.js";
import type { SsrFPolicy } from "./policy.js";
import { findBrowserPids, killBrowser } from "./processes.js";
import { Tab } from "./tab.js";

const logger = createSubsystemLogger("browser");
const LAUNCH_TIMEOUT_MS = 90_000;
const COOKIE_SAVE_DELAY_MS = 1_500;
const REAPER = fileURLToPath(new URL("./reaper.js", import.meta.url));

// Route everything through the policy proxy, and keep the browser itself quiet.
const PREFS: Record<string, string | number | boolean> = {
  "network.proxy.allow_hijacking_localhost": true,
  "network.proxy.allow_bypass": false,
  "network.proxy.failover_direct": false,
  "network.proxy.no_proxies_on": "",
  "network.dns.disablePrefetch": true,
  "network.trr.mode": 5,
  "network.http.http3.enable": false,
  "network.webtransport.enabled": false,
  "media.peerconnection.ice.proxy_only": true,
  "browser.sessionstore.resume_from_crash": false,
  "toolkit.telemetry.enabled": false,
  "toolkit.telemetry.unified": false,
  "toolkit.telemetry.server": "",
  "datareporting.healthreport.uploadEnabled": false,
  "datareporting.policy.dataSubmissionEnabled": false,
  "datareporting.usage.uploadEnabled": false,
  "app.normandy.enabled": false,
  "app.shield.optoutstudies.enabled": false,
  "app.update.enabled": false,
  "app.update.auto": false,
  "browser.crashReports.unsubmittedCheck.autoSubmit2": false,
  "browser.newtabpage.enabled": false,
  "browser.newtabpage.activity-stream.telemetry": false,
  "browser.ping-centre.telemetry": false,
  "browser.region.update.enabled": false,
  "browser.search.update": false,
  "browser.safebrowsing.malware.enabled": false,
  "browser.safebrowsing.phishing.enabled": false,
  "browser.safebrowsing.downloads.remote.enabled": false,
  "browser.startup.homepage_override.mstone": "ignore",
  "dom.push.connection.enabled": false,
  "extensions.getAddons.cache.enabled": false,
  "extensions.systemAddon.update.enabled": false,
  "extensions.update.enabled": false,
  "network.captive-portal-service.enabled": false,
  "network.connectivity-service.enabled": false,
  "services.settings.server": "data:,",
};

export type OpenTabOptions = { url?: string; label?: string; timeoutMs?: number };

export class FirefoxBrowser {
  readonly tabs = new Map<string, Tab>();
  lastTargetId?: string;
  startedAt = 0;
  /** Aborted when this browser process ends, for whatever reason. */
  lifetime = new AbortController();
  private context?: BrowserContext;
  private proxy?: PolicyProxy;
  private reaper?: ChildProcess;
  private starting?: Promise<void>;
  private stopping?: Promise<boolean>;
  private nextTabId = 1;
  private lost: Tab[] = [];
  private recentlyClosed: { tab: Tab; at: number }[] = [];
  private cookieTimer?: NodeJS.Timeout;
  private cookieWrite: Promise<void> = Promise.resolve();

  constructor(
    readonly profile: Profile,
    private readonly getPolicy: () => SsrFPolicy,
  ) {}

  get userDataDir(): string {
    // Camoufox and Firefox versions cannot share a profile directory.
    return path.join(this.profile.dir, this.profile.kind);
  }

  get running(): boolean {
    return this.context !== undefined;
  }

  /** Set while the browser is launching. */
  get launching(): Promise<void> | undefined {
    return this.starting;
  }

  get browserContext(): BrowserContext {
    if (!this.context) {
      throw new BrowserProfileUnavailableError("browser not running");
    }
    return this.context;
  }

  get policyProxy(): PolicyProxy | undefined {
    return this.proxy;
  }

  async pid(): Promise<number | null> {
    return this.running ? ((await findBrowserPids(this.userDataDir))[0] ?? null) : null;
  }

  // --- lifecycle ---

  async start(options: { headless?: boolean } = {}): Promise<void> {
    await this.stopping;
    if (!this.context) {
      this.starting ??= this.launch(options.headless ?? this.profile.headless).finally(() => {
        this.starting = undefined;
      });
      await this.starting;
    }
  }

  private async launch(headless: boolean): Promise<void> {
    const { profile } = this;
    if (profile.unsupported) {
      throw new BrowserProfileUnavailableError(
        `Browser profile "${profile.name}" is not supported on Firefox: ${profile.unsupported}.`,
      );
    }
    const executable = locateBrowser(profile);
    if (!executable) {
      throw new BrowserProfileUnavailableError(missingBrowserMessage(profile));
    }
    if (
      !headless &&
      process.platform === "linux" &&
      !process.env.DISPLAY &&
      !process.env.WAYLAND_DISPLAY
    ) {
      throw new BrowserProfileUnavailableError(
        `Cannot start profile "${profile.name}" with a window: no DISPLAY or WAYLAND_DISPLAY is set. Use headless mode or run under Xvfb.`,
        {
          metadata: {
            reason: "no_display_for_headed_profile",
            details: {
              profile: profile.name,
              requestedHeadless: false,
              headlessSource: profile.headlessSource,
              displayPresent: false,
            },
          },
        },
      );
    }
    await fs.mkdir(this.userDataDir, { recursive: true, mode: 0o700 });
    const leftovers = await killBrowser(this.userDataDir);
    if (leftovers) {
      logger.warn(`stopped a leftover ${profile.kind} process for profile "${profile.name}"`);
    }
    const proxy = new PolicyProxy(this.getPolicy);
    await proxy.start();
    let context: BrowserContext | undefined;
    try {
      const fingerprint =
        profile.kind === "camoufox"
          ? await loadFingerprint(profile.dir, executable.path, headless)
          : undefined;
      context = await firefox.launchPersistentContext(this.userDataDir, {
        executablePath: executable.path,
        headless,
        acceptDownloads: true,
        timeout: LAUNCH_TIMEOUT_MS,
        // The Gateway owns shutdown; Playwright must not install its own signal handlers.
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        proxy: {
          server: `http://127.0.0.1:${proxy.port}`,
          username: proxy.username,
          password: proxy.password,
        },
        firefoxUserPrefs: { ...fingerprint?.firefoxUserPrefs, ...PREFS },
        ...(fingerprint
          ? { env: { ...process.env, ...fingerprint.env }, viewport: fingerprint.viewport }
          : { channel: "moz-firefox", viewport: { width: 1280, height: 720 } }),
      });
      await this.restoreCookies(context);
    } catch (error) {
      await context?.close().catch(() => {});
      await killBrowser(this.userDataDir, 1_000);
      await proxy.stop();
      throw new BrowserProfileUnavailableError(
        `Could not start ${profile.kind} (${executable.path}): ${(error as Error).message}`,
        { cause: error },
      );
    }
    this.context = context;
    this.proxy = proxy;
    this.startedAt = Date.now();
    this.lifetime = new AbortController();
    this.startReaper();
    context.on("page", (page) => this.adopt(page));
    context.once("close", () => void this.onClosed(context));
    for (const page of context.pages()) {
      this.adopt(page).placeholder = page.url() === "about:blank";
    }
    await this.reopenLostTabs();
  }

  private startReaper() {
    const reaper = spawn(process.execPath, [REAPER, this.userDataDir], {
      detached: true, // survive a signal sent to the Gateway's process group
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    });
    reaper.on("error", (error) => logger.warn(`browser reaper failed: ${error.message}`));
    reaper.stdin?.on("error", () => {});
    reaper.unref();
    (reaper.stdin as { unref?: () => void } | null)?.unref?.();
    this.reaper = reaper;
  }

  /** The context closed: either stop() did it, or the browser died and the next start() recovers. */
  private async onClosed(context: BrowserContext) {
    if (this.context !== context) {
      return;
    }
    const crashed = !this.stopping;
    if (crashed) {
      // Stock Firefox reports its pages as closed just before the context.
      const justClosed = this.recentlyClosed
        .filter(({ at }) => Date.now() - at < 5_000)
        .map(({ tab }) => tab);
      this.lost = [...justClosed, ...this.tabs.values()].filter(
        (tab) => !tab.placeholder && !tab.closing,
      );
      logger.warn(`${this.profile.kind} for profile "${this.profile.name}" exited unexpectedly`);
    }
    this.context = undefined;
    this.tabs.clear();
    clearTimeout(this.cookieTimer);
    this.lifetime.abort(new BrowserProfileUnavailableError("browser stopped"));
    this.reaper?.kill("SIGKILL");
    this.reaper = undefined;
    const proxy = this.proxy;
    this.proxy = undefined;
    await proxy?.stop();
    if (crashed) {
      await killBrowser(this.userDataDir, 1_000);
    }
  }

  /** Closes within about `budgetMs`, by force if Firefox does not go on its own. */
  async stop(budgetMs = 13_000): Promise<boolean> {
    await this.starting?.catch(() => {});
    const context = this.context;
    if (!context) {
      return false;
    }
    this.stopping ??= (async () => {
      try {
        const limit = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms).unref());
        await Promise.race([this.saveCookies(), limit(budgetMs * 0.2)]);
        await Promise.race([context.close(), limit(budgetMs * 0.55)]);
        await killBrowser(this.userDataDir, budgetMs * 0.1);
        await this.onClosed(context);
        this.lost = [];
        this.lastTargetId = undefined;
        return true;
      } finally {
        this.stopping = undefined;
      }
    })();
    return await this.stopping;
  }

  // --- cookies: Firefox drops session cookies on exit and may lose recent ones when killed, and either
  // would log the agent out. Keep a copy and put it back on start.

  private get cookieFile(): string {
    return path.join(this.userDataDir, "openclaw-cookies.json");
  }

  private async restoreCookies(context: BrowserContext) {
    const saved = await fs.readFile(this.cookieFile, "utf8").then(JSON.parse, () => []);
    if (Array.isArray(saved) && saved.length) {
      await context
        .addCookies(saved)
        .catch(() => logger.warn("could not restore the saved cookies"));
    }
  }

  private async saveCookies() {
    clearTimeout(this.cookieTimer);
    const context = this.context;
    if (!context) {
      return;
    }
    const cookies = await context.cookies().catch(() => null);
    if (!cookies) {
      return;
    }
    this.cookieWrite = this.cookieWrite
      .then(async () => {
        const partial = `${this.cookieFile}.partial`;
        await fs.writeFile(partial, JSON.stringify(cookies), { mode: 0o600 });
        await fs.rename(partial, this.cookieFile);
      })
      .catch(() => logger.warn("could not save cookies"));
    await this.cookieWrite;
  }

  /** Call after anything that may have changed cookies. Debounced, so a crash loses seconds at most. */
  touchCookies() {
    clearTimeout(this.cookieTimer);
    this.cookieTimer = setTimeout(() => void this.saveCookies(), COOKIE_SAVE_DELAY_MS).unref();
  }

  // --- tabs ---

  private adopt(page: Page): Tab {
    const known = [...this.tabs.values()].find((tab) => tab.page === page);
    if (known) {
      return known;
    }
    const tab = new Tab(
      page,
      `t${this.nextTabId++}`,
      (host, since) => this.proxy?.wasBlocked(host, since) ?? false,
    );
    this.tabs.set(tab.targetId, tab);
    page.once("close", () => {
      this.tabs.delete(tab.targetId);
      this.recentlyClosed = [...this.recentlyClosed.slice(-20), { tab, at: Date.now() }];
      if (this.lastTargetId === tab.targetId) {
        this.lastTargetId = undefined;
      }
    });
    page.on("load", () => this.touchCookies());
    void page
      .opener()
      .then((opener) => {
        // A popup belongs to whoever is using the page that opened it.
        const parent = opener && [...this.tabs.values()].find((entry) => entry.page === opener);
        for (const session of parent ? parent.sessions : []) {
          tab.sessions.add(session);
        }
      })
      .catch(() => {});
    return tab;
  }

  private rekey(tab: Tab, targetId: string) {
    this.tabs.delete(tab.targetId);
    tab.targetId = targetId;
    this.tabs.set(targetId, tab);
  }

  private async reopenLostTabs() {
    const lost = this.lost;
    this.lost = [];
    this.recentlyClosed = [];
    for (const { targetId, label, page, sessions } of lost) {
      const tab = await this.openTab({ label });
      this.rekey(tab, targetId);
      for (const session of sessions) {
        tab.sessions.add(session);
      }
      const url = page.url();
      if (/^https?:/.test(url)) {
        await tab.page.goto(url, { waitUntil: "commit", timeout: 15_000 }).catch(() => {});
      }
    }
  }

  visibleTabs(): Tab[] {
    return [...this.tabs.values()].filter((tab) => !tab.placeholder);
  }

  async openTab(options: Pick<OpenTabOptions, "label"> = {}): Promise<Tab> {
    if (options.label && this.visibleTabs().some((tab) => tab.label === options.label)) {
      throw new Error(`Tab label "${options.label}" is already in use.`);
    }
    const placeholder = [...this.tabs.values()].find((tab) => tab.placeholder);
    const tab = placeholder ?? this.adopt(await this.browserContext.newPage());
    tab.placeholder = false;
    tab.label = options.label;
    this.use(tab);
    return tab;
  }

  async closeTab(tab: Tab): Promise<void> {
    if (this.tabs.size === 1) {
      // Firefox quits with its last window.
      this.adopt(await this.browserContext.newPage()).placeholder = true;
    }
    tab.closing = true;
    await tab.page.close();
    this.touchCookies();
  }

  use(tab: Tab) {
    tab.lastUsedAt = Date.now();
    this.lastTargetId = tab.targetId;
  }

  /** targetId, tabId (t1), label, or a unique targetId prefix. */
  findTab(reference: string): Tab {
    const needle = reference.trim();
    const tabs = this.visibleTabs();
    const exact = tabs.filter((tab) => [tab.targetId, tab.tabId, tab.label].includes(needle));
    const matches = exact.length
      ? exact
      : tabs.filter((tab) => tab.targetId.toLowerCase().startsWith(needle.toLowerCase()));
    if (matches.length > 1) {
      throw new BrowserTargetAmbiguousError();
    }
    if (!matches[0]) {
      throw new BrowserTabNotFoundError({ input: reference });
    }
    return matches[0];
  }

  /** The requested tab, else the last used one, else a fresh blank one. Starts the browser if needed. */
  async ensureTab(reference?: string): Promise<Tab> {
    await this.start();
    if (reference) {
      const tab = this.findTab(reference);
      this.use(tab);
      return tab;
    }
    const tab =
      (this.lastTargetId && this.tabs.get(this.lastTargetId)) ||
      this.visibleTabs().at(-1) ||
      (await this.openTab());
    this.use(tab);
    return tab;
  }
}
