// Every byte Firefox sends goes through this loopback proxy, so browser.ssrfPolicy holds for redirects,
// subresources, popups, workers, WebSockets and DNS rebinding: the host is resolved once, checked, and the
// checked address is the one dialled. Checking URLs in Playwright instead would miss most of those.
import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { resolveAllowedAddresses, type SsrFPolicy } from "./policy.js";

const CONNECT_TIMEOUT_MS = 30_000;
const MAX_BLOCKED = 100;
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export const BLOCKED_HEADER = "x-openclaw-ssrf-blocked";
/** Marks a reply this proxy made up because it could not reach the site. */
export const UNREACHABLE_HEADER = "x-openclaw-unreachable";

function withoutHopByHop(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const named = String(headers.connection ?? "")
    .toLowerCase()
    .split(",")
    .map((name) => name.trim());
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !HOP_BY_HOP.has(name) && !named.includes(name)),
  );
}

async function dial(addresses: readonly string[], port: number): Promise<net.Socket> {
  let failure: unknown = new Error("host has no addresses");
  for (const host of addresses) {
    const socket = net.connect({ host, port, noDelay: true });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.setTimeout(CONNECT_TIMEOUT_MS, () => reject(new Error("connect timed out")));
        socket.once("connect", resolve).once("error", reject);
      });
      socket.setTimeout(0);
      return socket;
    } catch (error) {
      socket.destroy();
      failure = error;
    }
  }
  throw failure;
}

export class PolicyProxy {
  readonly username = "openclaw";
  readonly password = randomBytes(24).toString("base64url");
  port = 0;
  private offline = false;
  private readonly blocked: { host: string; at: number }[] = [];
  private readonly sockets = new Set<Duplex>();
  private readonly server = http.createServer();

  constructor(private readonly getPolicy: () => SsrFPolicy) {
    this.server.on("connection", (socket) => this.track(socket));
    this.server.on("request", (req, res) => void this.forward(req, res));
    this.server.on("connect", (req, socket, head) => void this.tunnel(req, socket, head));
    this.server.on("upgrade", (_req, socket) => socket.destroy()); // Firefox tunnels ws:// with CONNECT
    this.server.on("clientError", (_error, socket) => socket.destroy());
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject).listen(0, "127.0.0.1", resolve);
    });
    this.port = (this.server.address() as net.AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Firefox applies its own offline switch late, so cut the connections here. */
  setOffline(offline: boolean) {
    this.offline = offline;
    if (offline) {
      for (const socket of this.sockets) {
        socket.destroy();
      }
    }
  }

  /** True when the policy refused this host at or after `since` (epoch ms). */
  wasBlocked(host: string, since: number): boolean {
    return this.blocked.some((entry) => entry.host === host && entry.at >= since);
  }



  private track(socket: Duplex) {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  }

  private authorized(req: http.IncomingMessage): boolean {
    const expected = Buffer.from(
      `Basic ${Buffer.from(`${this.username}:${this.password}`).toString("base64")}`,
    );
    const actual = Buffer.from(req.headers["proxy-authorization"] ?? "");
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  private async connect(hostname: string, port: number): Promise<net.Socket | "blocked"> {
    if (this.offline) {
      throw new Error("offline");
    }
    const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
    let addresses: readonly string[];
    try {
      addresses = await resolveAllowedAddresses(host, this.getPolicy());
    } catch (error) {
      if ((error as Error).name !== "SsrFBlockedError") {
        throw error;
      }
      this.blocked.push({ host, at: Date.now() });
      this.blocked.splice(0, this.blocked.length - MAX_BLOCKED);
      return "blocked";
    }
    return await dial(addresses, port);
  }

  private async tunnel(req: http.IncomingMessage, client: Duplex, head: Buffer) {
    const refuse = (status: string, extra = "") =>
      client.end(`HTTP/1.1 ${status}\r\n${extra}content-length: 0\r\nconnection: close\r\n\r\n`);
    if (!this.authorized(req)) {
      refuse("407 Proxy Authentication Required", 'proxy-authenticate: Basic realm="openclaw"\r\n');
      return;
    }
    const target = URL.parse(`http://${req.url}`);
    if (!target) {
      refuse("400 Bad Request");
      return;
    }
    try {
      const upstream = await this.connect(target.hostname, Number(target.port || 80));
      if (upstream === "blocked") {
        refuse("403 Forbidden", `${BLOCKED_HEADER}: 1\r\n`);
        return;
      }
      this.track(upstream);
      if (client.destroyed) {
        upstream.destroy();
        return;
      }
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client).pipe(upstream);
      upstream.once("close", () => client.destroy());
      client.once("close", () => upstream.destroy());
    } catch {
      refuse("502 Bad Gateway");
    }
  }

  private async forward(req: http.IncomingMessage, res: http.ServerResponse) {
    const refuse = (status: number, message: string, headers: http.OutgoingHttpHeaders = {}) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      req.resume();
      res.writeHead(status, { "content-type": "text/plain", ...headers }).end(message);
    };
    if (!this.authorized(req)) {
      refuse(407, "proxy authentication required", {
        "proxy-authenticate": 'Basic realm="openclaw"',
      });
      return;
    }
    const unreachable = (error: Error) => {
      const reason = (error as NodeJS.ErrnoException).code ?? error.message;
      refuse(502, `Could not connect: ${reason}`, {
        [UNREACHABLE_HEADER]: reason.replace(/[^\w .-]/g, "") || "failed",
      });
    };
    const target = URL.parse(req.url ?? "");
    if (target?.protocol !== "http:") {
      refuse(400, "bad proxy request");
      return;
    }
    try {
      const socket = await this.connect(target.hostname, Number(target.port || 80));
      if (socket === "blocked") {
        refuse(403, "Blocked by browser.ssrfPolicy", { [BLOCKED_HEADER]: "1" });
        return;
      }
      this.track(socket);
      const upstream = http.request(
        {
          createConnection: () => socket,
          method: req.method,
          path: `${target.pathname}${target.search}`,
          headers: { ...withoutHopByHop(req.headers), connection: "close" },
          setHost: false,
        },
        (reply) => {
          const headers = withoutHopByHop(reply.headers);
          // Only this proxy may set these.
          delete headers[BLOCKED_HEADER];
          delete headers[UNREACHABLE_HEADER];
          res.writeHead(reply.statusCode ?? 502, reply.statusMessage, headers);
          reply.pipe(res);
          reply.once("error", () => res.destroy());
        },
      );
      upstream.once("error", unreachable);
      res.once("close", () => socket.destroy());
      req.pipe(upstream);
    } catch (error) {
      unreachable(error as Error);
    }
  }
}
