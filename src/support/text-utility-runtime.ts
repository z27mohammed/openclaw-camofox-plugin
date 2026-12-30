import os from "node:os";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";

export { withTimeout } from "openclaw/plugin-sdk/security-runtime";
export { truncateUtf16Safe } from "openclaw/plugin-sdk/string-coerce-runtime";

export const CONFIG_DIR = resolveStateDir();
/** Core truncates longer tool results; results are cut to this first so they keep their closing marker. */
export const DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS = 16_000;

export function shortenHomePath(input: string): string {
  const home = os.homedir();
  return home && input.startsWith(home) ? `~${input.slice(home.length)}` : input;
}