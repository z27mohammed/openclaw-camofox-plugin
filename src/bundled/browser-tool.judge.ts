// Firefox shim: stands in for the upstream module of the same name so the vendored files stay unmodified.
export async function judgeBrowserPage(_params: unknown): Promise<{ targetId?: string }> {
  throw new Error("judge is not supported on Firefox. Use action=text or action=snapshot instead.");
}