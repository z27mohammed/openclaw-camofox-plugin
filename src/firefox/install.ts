// Browser discovery and the explicit, pinned, checksum-verified install. Nothing here downloads unless
// installBrowser() is called, and only `openclaw browser install` calls it, after asking.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { DATA_DIR, type BrowserKind, type Profile } from "./config.js";

const run = promisify(execFile);

type Pin = { version: string; url: string; sha256: string; bytes: number; executable: string };

const CAMOUFOX = "152.0.4-beta.30"; // the build camoufox-js 0.14.0 is made for
const FIREFOX = "162.0";
const camoufoxPin = (asset: string, bytes: number, sha256: string, executable: string): Pin => ({
  version: CAMOUFOX,
  url: `https://github.com/daijro/camoufox/releases/download/v${CAMOUFOX}/camoufox-${CAMOUFOX}-${asset}.zip`,
  sha256,
  bytes,
  executable,
});
const firefoxPin = (arch: string, bytes: number, sha256: string): Pin => ({
  version: FIREFOX,
  url: `https://archive.mozilla.org/pub/firefox/releases/${FIREFOX}/linux-${arch}/en-US/firefox-${FIREFOX}.tar.xz`,
  sha256,
  bytes,
  executable: "firefox/firefox",
});

const MAC_CAMOUFOX = "Camoufox.app/Contents/MacOS/camoufox";
export const PINS: Record<BrowserKind, Record<string, Pin>> = {
  camoufox: {
    "linux-x64": camoufoxPin(
      "lin.x86_64",
      663467670,
      "5720d45b894ce1770543de024c6f10d514b38be560fa2dc3226b3d8586caf672",
      "camoufox-bin",
    ),
    "linux-arm64": camoufoxPin(
      "lin.arm64",
      653870625,
      "60447260af8bebdb0ec3f2aa72f687b879e5598367303de2e3fdbc7a5be8c124",
      "camoufox-bin",
    ),
    "darwin-x64": camoufoxPin(
      "mac.x86_64",
      319886717,
      "f12f90a3650478e670064a2f071c13b998fdd1125f79dc9f6cad5a9b9395b4bc",
      MAC_CAMOUFOX,
    ),
    "darwin-arm64": camoufoxPin(
      "mac.arm64",
      312665777,
      "3b43e766574f286a6a63296cf58b660b7a3120952086c869b4df4c9a71604bc3",
      MAC_CAMOUFOX,
    ),
    "win32-x64": camoufoxPin(
      "win.x86_64",
      493141328,
      "ea52a02fb1cfb1813ef6a326bea03fb2b650c9774143d953a94a27bfc8f10072",
      "camoufox.exe",
    ),
  },
  firefox: {
    "linux-x64": firefoxPin(
      "x86_64",
      92570908,
      "3cd015b2a42a2ae679680bfc711c3fcc1e18efc76c0c1a91e3a020b5a1747c03",
    ),
    "linux-arm64": firefoxPin(
      "aarch64",
      82457960,
      "33ba86ddbf361fcc55e63dc4133370de2ed2a46d51f7d87bd753936aa54d03ff",
    ),
  },
};

export function currentPin(kind: BrowserKind): Pin | undefined {
  return PINS[kind][`${process.platform}-${process.arch}`];
}

export function installDir(kind: BrowserKind, version: string): string {
  return path.join(DATA_DIR, "browsers", `${kind}-${version}`);
}

function systemFirefoxCandidates(): string[] {
  switch (process.platform) {
    case "darwin":
      return ["/Applications/Firefox.app/Contents/MacOS/firefox"];
    case "win32":
      return [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]
        .filter((root) => root !== undefined)
        .map((root) => path.join(root, "Mozilla Firefox", "firefox.exe"));
    default:
      return ["/usr/lib/firefox/firefox", "/usr/lib64/firefox/firefox", "/opt/firefox/firefox"];
  }
}

export type BrowserLocation = { path: string; source: "config" | "installed" | "system" };

/** Where the browser for this profile is, or null. Snap Firefox is skipped: it cannot use our profile directory. */
export function locateBrowser(profile: Pick<Profile, "kind" | "executablePath">): BrowserLocation | null {
  if (profile.executablePath) {
    return fs.existsSync(profile.executablePath)
      ? { path: profile.executablePath, source: "config" }
      : null;
  }
  const pin = currentPin(profile.kind);
  const installed = pin && path.join(installDir(profile.kind, pin.version), pin.executable);
  if (installed && fs.existsSync(installed)) {
    return { path: installed, source: "installed" };
  }
  const system =
    profile.kind === "firefox"
      ? systemFirefoxCandidates().find((candidate) => fs.existsSync(candidate))
      : undefined;
  return system ? { path: system, source: "system" } : null;
}

export function missingBrowserMessage(profile: Pick<Profile, "kind" | "executablePath">): string {
  return profile.executablePath
    ? `No ${profile.kind} executable at ${profile.executablePath}. Fix executablePath in the plugin config.`
    : `No ${profile.kind} browser found. Run \`openclaw browser install ${profile.kind}\` (asks before downloading) or set executablePath in the plugin config.`;
}

async function extract(archive: string, target: string): Promise<void> {
  // Windows and macOS tar are bsdtar and read zip; GNU tar does not, so Linux needs unzip or python3.
  const attempts: [string, string[]][] =
    archive.endsWith(".zip") && process.platform === "linux"
      ? [
          ["unzip", ["-q", archive, "-d", target]],
          ["python3", ["-m", "zipfile", "-e", archive, target]],
        ]
      : [["tar", ["-xf", archive, "-C", target]]];
  for (const [index, [command, args]] of attempts.entries()) {
    try {
      await run(command, args, { maxBuffer: 16 << 20 });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || index === attempts.length - 1) {
        throw new Error(
          `Could not extract the browser archive (needs ${attempts.map(([name]) => name).join(" or ")}${archive.endsWith(".xz") ? " with xz" : ""}): ${(error as Error).message}`,
          { cause: error },
        );
      }
    }
  }
}

/** Downloads, verifies and unpacks one pinned build. The caller must already have the user's consent. */
export async function installPinned(
  pin: Pin,
  target: string,
  onProgress?: (receivedBytes: number) => void,
): Promise<string> {
  const executable = path.join(target, pin.executable);
  if (fs.existsSync(executable)) {
    return executable;
  }
  await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const work = await fsp.mkdtemp(`${target}.partial-`);
  try {
    const archive = path.join(work, path.basename(new URL(pin.url).pathname));
    const response = await fetch(pin.url);
    if (!response.ok || !response.body) {
      throw new Error(`Download failed: HTTP ${response.status} for ${pin.url}`);
    }
    const hash = createHash("sha256");
    let received = 0;
    await pipeline(
      Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          hash.update(chunk);
          onProgress?.((received += chunk.length));
          yield chunk;
        }
      },
      fs.createWriteStream(archive),
    );
    const actual = hash.digest("hex");
    if (actual !== pin.sha256) {
      throw new Error(`Checksum mismatch for ${pin.url}: expected ${pin.sha256}, got ${actual}. Nothing was installed.`);
    }
    const unpacked = path.join(work, "browser");
    await fsp.mkdir(unpacked);
    await extract(archive, unpacked);
    await fsp.chmod(path.join(unpacked, pin.executable), 0o755);
    // camoufox-js reads this to know which properties the build understands.
    const [version, build] = pin.version.split("-");
    await fsp.writeFile(path.join(unpacked, "version.json"), JSON.stringify({ version, build }));
    await fsp.rename(unpacked, target);
    return executable;
  } finally {
    await fsp.rm(work, { recursive: true, force: true });
  }
}
