import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { readRuntimeConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { CONFIG_DIR } from "../support/text-utility-runtime.js";
import { BrowserProfileNotFoundError } from "../bundled/browser/errors.js";

export const PLUGIN_ID = "openclaw-camofox-plugin";
export const DATA_DIR = path.join(CONFIG_DIR, "browser-firefox");

export type BrowserKind = "camoufox" | "firefox";
type BrowserChoice = { browser?: BrowserKind; executablePath?: string };
export type PluginConfig = BrowserChoice & { profiles?: Record<string, BrowserChoice> };

export type Profile = {
  name: string;
  kind: BrowserKind;
  executablePath?: string;
  headless: boolean;
  headlessSource: "env" | "profile" | "config" | "default";
  dir: string;
  /** Set when browser.profiles.<name> asks for something only Chromium has. */
  unsupported?: string;
};

export type ResolvedConfig = {
  root: OpenClawConfig;
  enabled: boolean;
  evaluateEnabled: boolean;
  defaultProfile: string;
  profiles: Profile[];
};

const DEFAULT_PROFILE = "openclaw";
const PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function readPluginConfig(root: OpenClawConfig): PluginConfig {
  return (root.plugins?.entries?.[PLUGIN_ID]?.config ?? {}) as PluginConfig;
}

export function resolveConfig(root: OpenClawConfig = readRuntimeConfig()): ResolvedConfig {
  const browser = root.browser ?? {};
  const plugin = readPluginConfig(root);
  const defaultProfile = browser.defaultProfile?.trim() || DEFAULT_PROFILE;
  const env = process.env.OPENCLAW_BROWSER_HEADLESS?.trim().toLowerCase();
  const names = new Set([defaultProfile, DEFAULT_PROFILE, ...Object.keys(browser.profiles ?? {})]);

  const profiles = [...names].map((name): Profile => {
    const raw = browser.profiles?.[name];
    const choice = { ...plugin, ...plugin.profiles?.[name] };
    const [headless, headlessSource] = env
      ? ([!["0", "false", "no"].includes(env), "env"] as const)
      : typeof raw?.headless === "boolean"
        ? ([raw.headless, "profile"] as const)
        : typeof browser.headless === "boolean"
          ? ([browser.headless, "config"] as const)
          : ([true, "default"] as const);
    const unsupported = !PROFILE_NAME.test(name)
      ? "its name is not a valid directory name"
      : raw?.driver && raw.driver !== "openclaw"
        ? `driver "${raw.driver}" attaches to a running Chrome`
        : raw?.cdpUrl || raw?.attachOnly
          ? "cdpUrl/attachOnly attach over CDP, which Firefox does not have"
          : undefined;
    return {
      name,
      kind: choice.browser ?? "camoufox",
      ...(choice.executablePath ? { executablePath: choice.executablePath } : {}),
      headless,
      headlessSource,
      dir: path.join(DATA_DIR, "profiles", name),
      ...(unsupported ? { unsupported } : {}),
    };
  });
  return {
    root,
    enabled: browser.enabled !== false,
    evaluateEnabled: browser.evaluateEnabled !== false,
    defaultProfile,
    profiles,
  };
}

export function findProfile(config: ResolvedConfig, name?: string): Profile {
  const wanted = name || config.defaultProfile;
  const profile = config.profiles.find((candidate) => candidate.name === wanted);
  if (!profile) {
    throw new BrowserProfileNotFoundError(
      `Browser profile "${wanted}" not found. Available profiles: ${config.profiles.map((entry) => entry.name).join(", ")}`,
    );
  }
  return profile;
}
