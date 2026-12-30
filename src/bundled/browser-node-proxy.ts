// Firefox shim: stands in for the upstream module of the same name so the vendored files stay unmodified.
type Route = { status: "resolved"; profile: string; driver?: string } | { status: "unavailable" };

export type BrowserProxyRequest = ((params: {
  method: string;
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  timeoutMs?: number;
  profile?: string;
  signal?: AbortSignal;
}) => Promise<unknown>) & {
  isHostFallbackActive: () => boolean;
  route: () => Route | undefined;
};