// browser.ssrfPolicy, evaluated with OpenClaw's own SSRF helpers so both browsers agree on what is private.
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  mergeSsrFPolicies,
  resolvePinnedHostnameWithPolicy,
  type SsrFPolicy,
} from "openclaw/plugin-sdk/ssrf-runtime";

export type { SsrFPolicy };

export class InvalidBrowserNavigationUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidBrowserNavigationUrlError"; // errors.ts maps this name to navigation_blocked
  }
}

export function resolveSsrfPolicy(config: OpenClawConfig): SsrFPolicy {
  const raw = config.browser?.ssrfPolicy;
  const merged = mergeSsrFPolicies({ ...raw, allowPrivateNetwork: false }) ?? {};
  return raw?.dangerouslyAllowPrivateNetwork === undefined
    ? merged
    : { ...merged, dangerouslyAllowPrivateNetwork: raw.dangerouslyAllowPrivateNetwork };
}

export function parseBrowserNavigationUrl(url: string): URL {
  const raw = url.trim();
  if (!raw) {
    throw new InvalidBrowserNavigationUrlError("url is required");
  }
  const parsed = URL.parse(raw);
  if (!parsed) {
    throw new InvalidBrowserNavigationUrlError(
      `Invalid URL: ${raw.includes("@") ? "[redacted credential-bearing URL]" : raw}`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new InvalidBrowserNavigationUrlError(
      "Navigation blocked: URL-embedded credentials are not supported for page navigation. Set HTTP Basic auth with `openclaw browser set credentials <username> <password>` or use an authenticated browser profile.",
    );
  }
  return parsed;
}

/** Resolves a host under the policy and returns the addresses it may be dialled at. Throws SsrFBlockedError. */
export async function resolveAllowedAddresses(
  hostname: string,
  policy: SsrFPolicy,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  const pinned = await resolvePinnedHostnameWithPolicy(hostname, { policy, signal });
  return pinned.addresses;
}

/** Agent- or operator-requested navigation: only http(s) and about:blank, and only allowed hosts. */
export async function assertNavigationAllowed(
  url: string,
  policy: SsrFPolicy,
  signal?: AbortSignal,
): Promise<void> {
  const parsed = parseBrowserNavigationUrl(url);
  if (parsed.href === "about:blank") {
    return;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new InvalidBrowserNavigationUrlError(
      `Navigation blocked: unsupported protocol "${parsed.protocol}"`,
    );
  }
  await resolveAllowedAddresses(parsed.hostname, policy, signal);
}

/** The page a tab already shows. Non-network documents (about:, data:, blob:) hold no private content. */
export async function assertCurrentUrlAllowed(url: string, policy: SsrFPolicy): Promise<void> {
  const parsed = URL.parse(url);
  if (parsed?.protocol === "http:" || parsed?.protocol === "https:") {
    await resolveAllowedAddresses(parsed.hostname, policy);
  }
}
