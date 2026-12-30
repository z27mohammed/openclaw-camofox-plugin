// Firefox shim: stands in for the upstream module of the same name so the vendored files stay unmodified.
export type SystemProfileInfo = { browser: string; id: string; name: string; hasCookies: boolean };
export type ImportSystemProfileParams = {
  browser?: string;
  systemProfile?: string;
  into?: string;
  domains?: string[];
  makeDefault?: boolean;
};
export type ImportSystemProfileResult = {
  ok: true;
  systemProfile: string;
  into: string;
  browser: string;
  cookies: { total: number; imported: number; skipped: number; failed: number };
  domains: string[];
};