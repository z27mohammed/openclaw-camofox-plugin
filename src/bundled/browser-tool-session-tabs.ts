// Firefox shim: stands in for the upstream module of the same name so the vendored files stay unmodified.
// Upstream persists CDP tab ownership; here a tab simply knows which sessions use it (Tab.sessions).
import { trackSessionTab, untrackSessionTab } from "../firefox/session-tabs.js";

type NodeRoute = {
  closeTarget: (params: { targetId: string; profile?: string }) => Promise<unknown>;
};

const currentTabs = new Map<string, string>();

export function createBrowserToolSessionTabs(params: {
  sessionKey?: string;
  profile: string;
  nodeRoute?: NodeRoute;
}) {
  const key = params.sessionKey ? `${params.sessionKey}\0${params.profile}` : undefined;
  const remember = (targetId: string | undefined) => {
    if (key && targetId) {
      currentTabs.set(key, targetId);
    }
  };
  const forget = (targetId: string | undefined) => {
    if (key && currentTabs.get(key) === targetId) {
      currentTabs.delete(key);
    }
  };
  return {
    /** The tab this session used last; a call without targetId means this one. */
    current: () => (key ? currentTabs.get(key) : undefined),
    forget,
    touch: async (targetId: string | undefined): Promise<void> => {
      remember(targetId);
    },
    untrack: async (targetId: string | undefined): Promise<void> => {
      forget(targetId);
      if (params.sessionKey && targetId) {
        untrackSessionTab(params.profile, targetId, params.sessionKey);
      }
    },
    trackOpened: async (
      result: unknown,
      _closeTab: (targetId: string, openedProfile?: string) => Promise<void>,
    ): Promise<void> => {
      const targetId = (result as { targetId?: string }).targetId;
      remember(targetId);
      if (params.sessionKey && targetId) {
        trackSessionTab(params.profile, targetId, params.sessionKey);
      }
    },
  };
}

export function forgetProfileTabs(profile: string) {
  for (const key of currentTabs.keys()) {
    if (key.endsWith(`\0${profile}`)) {
      currentTabs.delete(key);
    }
  }
}
