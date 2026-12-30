// Firefox shim: stands in for the upstream module of the same name so the vendored files stay unmodified.
export type BrowserProfileCapabilities = {
  usesChromeMcp: boolean;
  supportsBatchActions: boolean;
  supportsDownloads: boolean;
  supportsPdf: boolean;
  supportsRequests: boolean;
  supportsErrors: boolean;
  supportsPageText: boolean;
  supportsEmulation: boolean;
  supportsScreenshots: boolean;
  supportsVisualActions: boolean;
  supportsUploads: boolean;
  supportsDialogs: boolean;
  supportsConsole: boolean;
  supportsNativeSnapshots: boolean;
};

const FIREFOX: BrowserProfileCapabilities = {
  usesChromeMcp: false,
  supportsBatchActions: true,
  supportsDownloads: true,
  supportsPdf: true,
  supportsRequests: true,
  supportsErrors: true,
  supportsPageText: true,
  supportsEmulation: true,
  supportsScreenshots: true,
  supportsVisualActions: true,
  supportsUploads: true,
  supportsDialogs: true,
  supportsConsole: true,
  supportsNativeSnapshots: true,
};

export function getBrowserProfileCapabilities(_profile?: unknown): BrowserProfileCapabilities {
  return FIREFOX;
}