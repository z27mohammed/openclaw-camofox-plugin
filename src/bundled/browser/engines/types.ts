// Firefox shim: stands in for the upstream module of the same name so the vendored files stay unmodified.
export type BrowserEngineId = string;
export type BrowserEngineDescriptor = {
  id: BrowserEngineId;
  label: string;
  launchMode: "managed-or-attach" | "attach-only";
  sessionScope: "browser" | "connection";
  screenshotFidelity: "rendered" | "none";
};