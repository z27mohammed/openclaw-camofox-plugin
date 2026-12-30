// Firefox shim: stands in for the upstream module of the same name so the vendored files stay unmodified.
export type BrowserConsoleMessage = {
  type: string;
  text: string;
  timestamp: string;
  location?: { url?: string; lineNumber?: number; columnNumber?: number };
};
export type BrowserPageError = { message: string; name?: string; stack?: string; timestamp: string };
export type BrowserNetworkRequest = {
  id: string;
  timestamp: string;
  method: string;
  url: string;
  resourceType?: string;
  status?: number;
  ok?: boolean;
  failureText?: string;
};