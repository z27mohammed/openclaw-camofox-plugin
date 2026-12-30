// Firefox shim: stands in for the upstream module of the same name so the vendored files stay unmodified.
type TabIdentity = { targetId: string; suggestedTargetId?: string; tabId?: string; label?: string };

/** Only used to check that an action names the tab the request already resolved. */
export function resolveTargetIdFromTabs(
  input: string,
  tabs: TabIdentity[],
): { ok: true; targetId: string } | { ok: false } {
  const needle = input.trim();
  const tab = tabs.find(
    (entry) =>
      [entry.targetId, entry.suggestedTargetId, entry.tabId, entry.label].includes(needle) ||
      (needle && entry.targetId.toLowerCase().startsWith(needle.toLowerCase())),
  );
  return tab ? { ok: true, targetId: tab.targetId } : { ok: false };
}