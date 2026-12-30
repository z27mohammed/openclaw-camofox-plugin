// Firefox shim: stands in for the upstream module of the same name so the vendored files stay unmodified.
export function resolveBrowserEngine(_engine?: string): { defaultSnapshotRefs?: "aria" | "role" } {
  return {};
}