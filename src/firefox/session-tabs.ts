// Which sessions use which tab. Tabs opened by an agent close when its last session ends.
import { runningBrowsers } from "./runtime.js";

function findTab(profile: string, targetId: string) {
  return runningBrowsers()
    .find((browser) => browser.profile.name === profile)
    ?.tabs.get(targetId);
}

export function trackSessionTab(profile: string, targetId: string, sessionKey: string) {
  findTab(profile, targetId)?.sessions.add(sessionKey);
}

export function untrackSessionTab(profile: string, targetId: string, sessionKey: string) {
  findTab(profile, targetId)?.sessions.delete(sessionKey);
}

export function isSessionTab(profile: string, targetId: string, sessionKey: string): boolean {
  return findTab(profile, targetId)?.sessions.has(sessionKey) === true;
}
