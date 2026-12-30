// Talks to the Gateway the way the Control UI's Browser panel does: one long-lived operator connection for
// browser.request, plus the screencast WebSocket.
import { GatewayClient as SdkClient } from "openclaw/plugin-sdk/gateway-runtime";
import { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";

export class GatewayClient {
  static async connect({ port, token }) {
    const self = new GatewayClient();
    self.port = port;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("gateway connect timed out")), 60_000);
      self.client = new SdkClient({
        url: `ws://127.0.0.1:${port}`,
        token,
        clientName: "gateway-client",
        mode: "backend",
        role: "operator",
        scopes: ["operator.admin", "operator.read", "operator.write"],
        requestTimeoutMs: 120_000,
        onHelloOk: () => {
          clearTimeout(timer);
          resolve();
        },
        onConnectError: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      self.client.start();
    });
    return self;
  }

  request(method, params) {
    return this.client.request(method, params);
  }

  /** Resolves with the first metadata message and a frame that arrives after `change` ran. */
  async watchScreencast(wsPath, change) {
    const socket = new WebSocket(`ws://127.0.0.1:${this.port}${wsPath}`);
    socket.binaryType = "nodebuffer";
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no screencast frame within 30s")), 30_000);
        let ready;
        socket.on("unexpected-response", (_request, response) => {
          clearTimeout(timer);
          reject(new Error(`HTTP ${response.statusCode}`));
        });
        socket.on("error", reject);
        socket.on("close", (code, reason) => reject(new Error(`closed ${code} ${reason}`)));
        socket.on("message", (data, binary) => {
          if (!binary) {
            const message = JSON.parse(data.toString());
            if (message.type === "ready") {
              ready = message;
              void change?.().catch(reject);
            }
            return;
          }
          const length = data.readUInt32BE(0);
          if (ready) {
            clearTimeout(timer);
            resolve({
              ready,
              frame: { ...JSON.parse(data.subarray(4, 4 + length).toString()), jpeg: data.subarray(4 + length) },
            });
          }
        });
      });
    } finally {
      socket.removeAllListeners("close");
      socket.on("error", () => {});
      socket.terminate();
    }
  }

  close() {
    this.client.stop();
  }
}
