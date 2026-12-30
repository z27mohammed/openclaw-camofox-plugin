// One browser tab: its identity for the agent, its bounded observation logs, and its dialogs.
import { randomUUID } from "node:crypto";
import type { Dialog, Download, FrameLocator, Locator, Page, Request } from "playwright-core";
import type {
  BrowserConsoleMessage,
  BrowserNetworkRequest,
  BrowserPageError,
} from "../bundled/browser/pw-session.js";
import { BLOCKED_HEADER, UNREACHABLE_HEADER } from "./policy-proxy.js";

const MAX_CONSOLE = 500;
const MAX_ERRORS = 200;
const MAX_REQUESTS = 500;
const MAX_RECENT_DIALOGS = 20;
const DIALOG_TIMEOUT_MS = 120_000;

export type DialogRecord = {
  id: string;
  type: string;
  message: string;
  defaultValue?: string;
  openedAt: string;
  closedAt?: string;
  closedBy?: "agent" | "armed" | "timeout";
};
type PendingDialog = DialogRecord & { dialog: Dialog; timer: NodeJS.Timeout };

/** An action stopped because the page opened a modal dialog. */
export class DialogBlockedError extends Error {}

const now = () => new Date().toISOString();

function push<T>(list: T[], entry: T, max: number) {
  list.push(entry);
  if (list.length > max) {
    list.splice(0, list.length - max);
  }
}

export class Tab {
  targetId = randomUUID().replaceAll("-", "").toUpperCase();
  label?: string;
  /** Session keys whose agents or panels use this tab. */
  readonly sessions = new Set<string>();
  /** The blank page Firefox needs to stay open; not shown until something uses it. */
  placeholder = false;
  lastUsedAt = Date.now();
  crashed = false;
  /** Bumped on every main-frame navigation; refs and [new] marks belong to one document. */
  documentId = 0;
  refs = new Map<string, { role: string; name?: string }>();
  refScope: Page | FrameLocator;
  snapshotKeys = new Map<string, Set<string>>();
  console: BrowserConsoleMessage[] = [];
  errors: BrowserPageError[] = [];
  requests: BrowserNetworkRequest[] = [];
  downloads: Download[] = [];
  /** Host of a main-frame navigation the policy proxy refused since last taken. */
  private blockedNavigation?: string;
  /** Set while the tab shows the proxy's "could not connect" reply instead of a site. */
  unreachable?: string;
  /** Set when the plugin itself closes the tab, so a crash does not bring it back. */
  closing = false;
  private readonly pending: PendingDialog[] = [];
  private readonly recent: DialogRecord[] = [];
  private armed?: { accept: boolean; promptText?: string; timer: NodeJS.Timeout };
  private nextDialogId = 1;
  private readonly dialogWaiters = new Set<() => void>();

  constructor(
    readonly page: Page,
    readonly tabId: string,
    wasBlocked: (host: string, since: number) => boolean,
  ) {
    this.refScope = page;
    const inFlight = new WeakMap<Request, { record: BrowserNetworkRequest; startedAt: number }>();
    const isMainNavigation = (request: Request) => {
      try {
        return request.isNavigationRequest() && request.frame() === page.mainFrame();
      } catch {
        return false; // service worker requests have no frame
      }
    };
    page.on("console", (message) => {
      const { url, lineNumber, columnNumber } = message.location();
      push(
        this.console,
        {
          type: message.type(),
          text: message.text(),
          timestamp: now(),
          location: { url, lineNumber, columnNumber },
        },
        MAX_CONSOLE,
      );
    });
    page.on("pageerror", (error) =>
      push(
        this.errors,
        {
          message: error.message,
          name: error.name,
          ...(error.stack ? { stack: error.stack } : {}),
          timestamp: now(),
        },
        MAX_ERRORS,
      ),
    );
    page.on("request", (request) => {
      const record: BrowserNetworkRequest = {
        id: randomUUID(),
        timestamp: now(),
        method: request.method(),
        url: request.url(),
        resourceType: request.resourceType(),
      };
      inFlight.set(request, { record, startedAt: Date.now() });
      push(this.requests, record, MAX_REQUESTS);
    });
    page.on("response", (response) => {
      const entry = inFlight.get(response.request());
      if (entry) {
        entry.record.status = response.status();
        entry.record.ok = response.ok();
      }
      if (isMainNavigation(response.request())) {
        const headers = response.headers();
        if (headers[BLOCKED_HEADER]) {
          this.blockedNavigation = new URL(response.url()).hostname;
        }
        this.unreachable = headers[UNREACHABLE_HEADER]
          ? `${new URL(response.url()).host} (${headers[UNREACHABLE_HEADER]})`
          : undefined;
      }
    });
    page.on("requestfailed", (request) => {
      const entry = inFlight.get(request);
      if (!entry) {
        return;
      }
      entry.record.failureText = request.failure()?.errorText;
      const host = URL.parse(request.url())?.hostname.replace(/^\[|\]$/g, "") ?? "";
      if (isMainNavigation(request) && wasBlocked(host, entry.startedAt)) {
        this.blockedNavigation = host;
      }
    });
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) {
        this.documentId += 1;
        this.refs.clear();
        this.snapshotKeys.clear();
      }
    });
    page.on("crash", () => {
      this.crashed = true;
    });
    page.on("download", (download) => push(this.downloads, download, 20));
    page.on("dialog", (dialog) => this.onDialog(dialog));
  }

  takeBlockedNavigation(): string | undefined {
    const host = this.blockedNavigation;
    this.blockedNavigation = undefined;
    return host;
  }

  /** Resolves a snapshot ref. `f0e3` (bundled style for the main frame) and `e3` are the same element. */
  locate(target: { ref?: string; selector?: string }): Locator {
    if (!target.ref) {
      return this.page.locator(target.selector!);
    }
    const ref = target.ref.trim().replace(/^@|^ref=/, "").replace(/^f0(?=e\d)/, "");
    if (!this.refs.has(ref)) {
      throw new Error(
        `Unknown ref "${target.ref}". Run a new snapshot and use a ref from that snapshot.`,
      );
    }
    return this.refScope.locator(`aria-ref=${ref}`);
  }

  // --- dialogs ---

  dialogState(): { dialogs: { pending: DialogRecord[]; recent: DialogRecord[] } } {
    return {
      dialogs: {
        pending: this.pending.map(({ dialog: _dialog, timer: _timer, ...record }) => record),
        recent: [...this.recent],
      },
    };
  }

  get blockedByDialog(): boolean {
    return this.pending.length > 0;
  }

  /** Rejects with DialogBlockedError as soon as a dialog is waiting for an answer. */
  async raceDialog<T>(work: Promise<T>): Promise<T> {
    let waiter = () => {};
    const blocked = new Promise<never>((_, reject) => {
      waiter = () => reject(new DialogBlockedError("Browser action blocked by a modal dialog."));
      if (this.blockedByDialog) {
        waiter();
      }
      this.dialogWaiters.add(waiter);
    });
    work.catch(() => {}); // it may fail later, after the dialog already ended the race
    try {
      return await Promise.race([work, blocked]);
    } finally {
      this.dialogWaiters.delete(waiter);
    }
  }

  /** Answers a waiting dialog, or the next one if none is waiting. */
  async answerDialog(params: {
    accept: boolean;
    promptText?: string;
    dialogId?: string;
    timeoutMs?: number;
  }): Promise<void> {
    const entry = params.dialogId
      ? this.pending.find(({ id }) => id === params.dialogId)
      : this.pending[0];
    if (entry) {
      await this.close(entry, "agent", params);
      return;
    }
    if (params.dialogId) {
      throw new Error(`Dialog "${params.dialogId}" is not pending.`);
    }
    clearTimeout(this.armed?.timer);
    this.armed = {
      accept: params.accept,
      promptText: params.promptText,
      timer: setTimeout(() => (this.armed = undefined), params.timeoutMs ?? DIALOG_TIMEOUT_MS).unref(),
    };
  }

  private onDialog(dialog: Dialog) {
    const entry: PendingDialog = {
      id: `d${this.nextDialogId++}`,
      type: dialog.type(),
      message: dialog.message(),
      ...(dialog.defaultValue() ? { defaultValue: dialog.defaultValue() } : {}),
      openedAt: now(),
      dialog,
      timer: setTimeout(
        () => void this.close(entry, "timeout", { accept: false }).catch(() => {}),
        DIALOG_TIMEOUT_MS,
      ).unref(),
    };
    this.pending.push(entry);
    const armed = this.armed;
    if (armed) {
      clearTimeout(armed.timer);
      this.armed = undefined;
      void this.close(entry, "armed", armed).catch(() => {});
      return;
    }
    for (const waiter of this.dialogWaiters) {
      waiter();
    }
  }

  private async close(
    entry: PendingDialog,
    closedBy: DialogRecord["closedBy"],
    answer: { accept: boolean; promptText?: string },
  ) {
    const index = this.pending.indexOf(entry);
    if (index < 0) {
      return;
    }
    this.pending.splice(index, 1);
    clearTimeout(entry.timer);
    const { dialog, timer: _timer, ...record } = entry;
    push(this.recent, { ...record, closedAt: now(), closedBy }, MAX_RECENT_DIALOGS);
    await (answer.accept ? dialog.accept(answer.promptText) : dialog.dismiss());
  }
}
