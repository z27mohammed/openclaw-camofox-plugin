// Manual takeover from the Control UI Browser panel. While one connection holds a profile, input from
// everyone else (including the agent) is refused. Same rules and wording as the bundled plugin.
export const BROWSER_OPERATOR_CONTROL_MESSAGE =
  "Browser input paused while the operator has control; wait until they release control in the Browser panel";
const IDLE_MS = 5 * 60_000;

export type Requester = {
  connId?: string;
  signal: AbortSignal;
  isCurrent: () => boolean;
};

const OBSERVATION_POSTS = new Set([
  "/screenshot",
  "/pdf",
  "/screencast",
  "/response/body",
  "/trace/start",
  "/trace/stop",
]);

export function isInputRoute(method: string, path: string): boolean {
  return method !== "GET" && path !== "/control" && !OBSERVATION_POSTS.has(path);
}

export class OperatorControl {
  private readonly holders = new Map<string, { connId: string; touch: () => void; release: () => void }>();

  admits(profile: string, connId?: string): boolean {
    const holder = this.holders.get(profile);
    return !holder || holder.connId === connId;
  }

  isHeld(profile: string): boolean {
    return this.holders.has(profile);
  }

  noteInput(profile: string, connId?: string) {
    const holder = this.holders.get(profile);
    if (holder && holder.connId === connId) {
      holder.touch();
    }
  }

  status(profile: string, connId?: string) {
    const holder = this.holders.get(profile);
    return {
      available: connId !== undefined,
      controlled: holder !== undefined,
      byYou: holder !== undefined && holder.connId === connId,
    };
  }

  take(profile: string, requester: Requester & { connId: string }) {
    const { connId, signal } = requester;
    this.holders.get(profile)?.release();
    let timer: NodeJS.Timeout;
    const release = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", release);
      if (this.holders.get(profile)?.release === release) {
        this.holders.delete(profile);
      }
    };
    const touch = () => {
      clearTimeout(timer);
      timer = setTimeout(release, IDLE_MS).unref();
    };
    this.holders.set(profile, { connId, touch, release });
    touch();
    signal.addEventListener("abort", release, { once: true }); // the panel disconnected
    if (signal.aborted) {
      release();
    }
    return this.status(profile, connId);
  }

  release(profile: string, connId?: string) {
    const holder = this.holders.get(profile);
    if (holder && holder.connId === connId) {
      holder.release();
    }
    return this.status(profile, connId);
  }
}
