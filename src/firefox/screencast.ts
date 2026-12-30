// Live view for the Control UI panel: Firefox JPEG frames over a WebSocket, in the bundled wire format
// (uint32 header length, JSON header, JPEG). Tickets are single use and expire after a minute.
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { getPluginRuntimeGatewayRequestScope } from "openclaw/plugin-sdk/plugin-runtime";
import {
  createOneTimeTicketStore,
  rejectWebSocketUpgrade,
  startWebSocketKeepalive,
  WebSocketServer,
  type WebSocket,
} from "openclaw/plugin-sdk/websocket-runtime";
import type { Frame } from "playwright-core";
import type { FirefoxBrowser } from "./browser.js";
import type { Requester } from "./control.js";
import type { Tab } from "./tab.js";

export const SCREENCAST_PATH = "/browser/screencast";
const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;

type Ticket = {
  browser: FirefoxBrowser;
  tab: Tab;
  size: { width: number; height: number };
  quality: number;
  requester?: Requester;
  assertUrlAllowed: (url: string) => Promise<void>;
};

const tickets = createOneTimeTicketStore<Ticket>({ ttlMs: 60_000 });
const server = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
const casts = new Map<Tab, Screencast>();

class Screencast {
  readonly viewers = new Map<WebSocket, Ticket>();
  private closed = false;
  private last?: { data: Buffer; width: number; height: number };

  constructor(private readonly ticket: Ticket) {}

  private get page() {
    return this.ticket.tab.page;
  }

  async start() {
    const { browser, size, quality } = this.ticket;
    this.page.on("framenavigated", this.onNavigated);
    this.page.on("load", this.onLoad);
    this.page.once("close", this.onGone);
    browser.lifetime.signal.addEventListener("abort", this.onGone, { once: true });
    try {
      if (!(await this.checkUrl())) {
        return;
      }
      await this.page.screencast.start({
        size,
        quality,
        onFrame: ({ data, viewportWidth, viewportHeight }) => {
          this.last = { data, width: viewportWidth, height: viewportHeight };
          this.broadcastFrame();
        },
      });
      if (this.closed) {
        await this.page.screencast.stop().catch(() => {});
        return;
      }
      if (!this.last) {
        // A still page may not paint again, so send what it shows now.
        const viewport = await this.page.evaluate(() => [window.innerWidth, window.innerHeight]);
        const data = await this.page.screenshot({ type: "jpeg", quality });
        this.last ??= { data, width: viewport[0]!, height: viewport[1]! };
        this.broadcastFrame();
      }
    } catch {
      this.close(4004, "target_closed");
    }
  }

  async add(ws: WebSocket, ticket: Ticket) {
    const onRequesterGone = () => ws.close(4006, "authority_revoked");
    this.viewers.set(ws, ticket);
    ticket.requester?.signal.addEventListener("abort", onRequesterGone, { once: true });
    ws.once("close", () => {
      ticket.requester?.signal.removeEventListener("abort", onRequesterGone);
      this.viewers.delete(ws);
      if (!this.viewers.size) {
        this.close();
      }
    });
    this.sendText(ws, { type: "ready", targetId: this.ticket.tab.targetId, ...(await this.meta()) });
    if (this.last) {
      this.sendFrame(ws);
    }
  }

  close(code?: number, reason?: string) {
    if (this.closed) {
      return;
    }
    this.closed = true;
    casts.delete(this.ticket.tab);
    this.page.off("framenavigated", this.onNavigated);
    this.page.off("load", this.onLoad);
    this.page.off("close", this.onGone);
    this.ticket.browser.lifetime.signal.removeEventListener("abort", this.onGone);
    void this.page.screencast.stop().catch(() => {});
    for (const ws of this.viewers.keys()) {
      ws.close(code, reason);
    }
  }

  private readonly onGone = () => this.close(4004, "target_closed");
  private readonly onLoad = () => void this.broadcastMeta(false);
  private readonly onNavigated = (frame: Frame) => {
    if (frame === this.page.mainFrame()) {
      void this.checkUrl().then(async (allowed) => {
        if (allowed) {
          await this.broadcastMeta(true);
        }
      });
    }
  };

  private async checkUrl(): Promise<boolean> {
    try {
      await this.ticket.assertUrlAllowed(this.page.url());
      return !this.closed;
    } catch {
      this.close(4003, "navigation_blocked");
      return false;
    }
  }

  private async meta() {
    return { url: this.page.url(), title: await this.page.title().catch(() => "") };
  }

  private async broadcastMeta(navigated: boolean) {
    const meta = await this.meta();
    for (const ws of this.viewers.keys()) {
      this.sendText(ws, { type: "meta", ...meta, ...(navigated ? { navigated: true } : {}) });
    }
  }

  private broadcastFrame() {
    for (const ws of this.viewers.keys()) {
      this.sendFrame(ws);
    }
  }

  private isCurrent(ws: WebSocket): boolean {
    if (ws.readyState !== 1) {
      return false;
    }
    if (this.viewers.get(ws)?.requester?.isCurrent() === false) {
      ws.close(4006, "authority_revoked");
      return false;
    }
    return true;
  }

  private sendText(ws: WebSocket, message: object) {
    if (this.isCurrent(ws)) {
      ws.send(JSON.stringify(message));
    }
  }

  private sendFrame(ws: WebSocket) {
    // A slow viewer skips frames instead of falling behind.
    if (!this.last || !this.isCurrent(ws) || ws.bufferedAmount >= MAX_BUFFERED_BYTES) {
      return;
    }
    const { data, width, height } = this.last;
    const header = Buffer.from(
      JSON.stringify({ url: this.page.url(), cssWidth: width, cssHeight: height }),
    );
    const length = Buffer.alloc(4);
    length.writeUInt32BE(header.length);
    ws.send(Buffer.concat([length, header, data]));
  }
}

export function mintScreencastTicket(ticket: Ticket): { token: string; expiresAtMs: number } {
  return tickets.mint(ticket, {
    revokeSignal: ticket.requester
      ? AbortSignal.any([ticket.requester.signal, ticket.browser.lifetime.signal])
      : ticket.browser.lifetime.signal,
  });
}

export async function handleScreencastUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname !== SCREENCAST_PATH) {
    return false;
  }
  const ticket = tickets.consume(url.searchParams.get("token") ?? "");
  const ingress = getPluginRuntimeGatewayRequestScope();
  if (
    !ticket ||
    ticket.requester?.isCurrent() === false ||
    ticket.browser.lifetime.signal.aborted ||
    ingress?.signal?.aborted ||
    ingress?.hasCurrentClientAuthority?.() === false
  ) {
    rejectWebSocketUpgrade(socket, { status: 401 });
    return true;
  }
  server.handleUpgrade(req, socket, head, (ws: WebSocket) => {
    startWebSocketKeepalive(ws, () => ws.terminate());
    ws.on("error", () => ws.terminate());
    ws.on("message", (_data: unknown, binary: boolean) => {
      if (binary) {
        ws.close(1003, "view_only");
      }
    });
    if (ticket.tab.page.isClosed()) {
      ws.close(4004, "target_closed");
      return;
    }
    let cast = casts.get(ticket.tab);
    if (!cast) {
      cast = new Screencast(ticket);
      casts.set(ticket.tab, cast);
      void cast.start();
    }
    void cast.add(ws, ticket);
  });
  return true;
}

export function stopScreencasts() {
  tickets.clear();
  for (const cast of casts.values()) {
    cast.close(1012, "gateway shutting down");
  }
}
