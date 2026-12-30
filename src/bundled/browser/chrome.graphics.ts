// Firefox shim: stands in for the upstream module of the same name so the vendored files stay unmodified.
export function formatBrowserGraphicsSummary(_graphics: unknown): string {
  return "not reported by Firefox";
}