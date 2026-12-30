// Vendored from openclaw/openclaw extensions/browser/src/browser/profile.types.ts (MIT). Do not edit; see scripts/vendor.mjs.
import type { BrowserProfileConfig } from "openclaw/plugin-sdk/config-contracts";

export type ManagedBrowserHeadlessSource = "request" | "env" | "profile" | "config" | "default";

export type ResolvedBrowserProfile = {
  name: string;
  engine?: NonNullable<BrowserProfileConfig["engine"]>;
  cdpPort: number;
  cdpUrl: string;
  cdpHost: string;
  cdpIsLoopback: boolean;
  userDataDir?: string;
  mcpCommand?: string;
  mcpArgs?: string[];
  color: string;
  driver: "openclaw" | "existing-session" | "extension";
  executablePath?: string;
  headless: boolean;
  headlessSource?: "profile" | "config" | "default";
  attachOnly: boolean;
};
