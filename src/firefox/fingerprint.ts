// One Camoufox fingerprint per profile and browser build, kept on disk: a logged-in profile that changes
// its screen, fonts and GPU on every start looks more suspicious than one that never changes.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export type Fingerprint = {
  env: Record<string, string>;
  firefoxUserPrefs: Record<string, string | number | boolean>;
  viewport: { width: number; height: number };
};

const WORKER = fileURLToPath(new URL("./fingerprint-worker.js", import.meta.url));

function installRoot(executablePath: string): string {
  // camoufox-js wants the directory holding version.json; on macOS that is beside Camoufox.app.
  return process.platform === "darwin"
    ? path.resolve(executablePath, "../../../..")
    : path.dirname(executablePath);
}

/**
 * Camoufox can pin the window size, but then every later resize (act:resize, the panel) hangs. Take the size
 * out of the fingerprint and use it as the starting viewport, capped so screenshots stay a sensible size.
 */
function releaseWindowSize(raw: Omit<Fingerprint, "viewport">): Fingerprint {
  const { env, firefoxUserPrefs } = raw;
  const chunks = Object.keys(env)
    .filter((name) => name.startsWith("CAMOU_CONFIG_"))
    .toSorted((a, b) => Number(a.split("_").at(-1)) - Number(b.split("_").at(-1)));
  const config = JSON.parse(chunks.map((name) => env[name]).join("")) as Record<string, unknown>;
  const size = (name: string, min: number, max: number) =>
    Math.max(min, Math.min(max, Number(config[name]) || max));
  const viewport = {
    width: size("window.innerWidth", 1_024, 1_440),
    height: size("window.innerHeight", 640, 900),
  };
  for (const name of Object.keys(config)) {
    if (/^window\.(inner|outer)(Width|Height)$|^window\.screen[XY]$/.test(name)) {
      delete config[name];
    }
  }
  const text = JSON.stringify(config);
  const chunkSize = process.platform === "win32" ? 2_047 : 32_767;
  const rest = Object.fromEntries(Object.entries(env).filter(([name]) => !chunks.includes(name)));
  for (let index = 0; index * chunkSize < text.length; index += 1) {
    rest[`CAMOU_CONFIG_${index + 1}`] = text.slice(index * chunkSize, (index + 1) * chunkSize);
  }
  return { env: rest, firefoxUserPrefs, viewport };
}

export async function loadFingerprint(
  profileDir: string,
  executablePath: string,
  headless: boolean,
): Promise<Fingerprint> {
  const root = installRoot(executablePath);
  const build = await fs.readFile(path.join(root, "version.json"), "utf8").catch(() => {
    throw new Error(
      `Camoufox at ${executablePath} has no version.json, so its build is unknown. Install the supported build with \`openclaw browser install camoufox\`.`,
    );
  });
  const file = path.join(profileDir, "fingerprint.json");
  const saved = await fs.readFile(file, "utf8").then(JSON.parse, () => null);
  if (saved?.build === build && saved.executablePath === executablePath) {
    return saved.fingerprint as Fingerprint;
  }
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [WORKER, executablePath, String(headless)],
    {
      env: { ...process.env, CAMOUFOX_INSTALL_DIR: root },
      maxBuffer: 16 << 20,
      timeout: 60_000,
      windowsHide: true,
    },
  );
  const fingerprint = releaseWindowSize(JSON.parse(stdout.trim().split("\n").at(-1)!));
  await fs.writeFile(file, JSON.stringify({ build, executablePath, fingerprint }), { mode: 0o600 });
  return fingerprint;
}
