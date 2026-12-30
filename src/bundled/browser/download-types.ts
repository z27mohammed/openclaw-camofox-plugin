// Vendored from openclaw/openclaw extensions/browser/src/browser/download-types.ts (MIT). Do not edit; see scripts/vendor.mjs.
export type BrowserDownloadResult = {
  url: string;
  suggestedFilename: string;
  path: string;
};

export type BrowserDownloadCandidate = Omit<BrowserDownloadResult, "path">;
