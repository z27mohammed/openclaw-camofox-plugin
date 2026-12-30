// Finds and stops Firefox processes by the profile directory on their command line. Kept free of
// OpenClaw imports because reaper.ts runs it in a bare Node process.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

async function listProcesses(): Promise<{ pid: number; args: string[] }[]> {
  if (process.platform === "linux") {
    const pids = (await fs.readdir("/proc")).filter((name) => /^\d+$/.test(name));
    const found = await Promise.all(
      pids.map(async (pid) => ({
        pid: Number(pid),
        args: (await fs.readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).split("\0"),
      })),
    );
    return found.filter(({ args }) => args[0]);
  }
  const { stdout } =
    process.platform === "win32"
      ? await run(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            "Get-CimInstance Win32_Process | Where-Object CommandLine | ForEach-Object { \"$($_.ProcessId) $($_.CommandLine)\" }",
          ],
          { maxBuffer: 32 << 20, windowsHide: true },
        )
      : await run("ps", ["-axo", "pid=,command="], { maxBuffer: 32 << 20 });
  return stdout.split(/\r?\n/).flatMap((line) => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    return match ? [{ pid: Number(match[1]), args: [match[2]!] }] : [];
  });
}

/** Main browser processes started with `-profile <dir>` (child processes exit with them). */
export async function findBrowserPids(profileDir: string): Promise<number[]> {
  return (await listProcesses())
    .filter(({ pid, args }) => {
      if (pid === process.pid) {
        return false;
      }
      if (args.length > 1) {
        const at = args.findIndex((arg) => arg === "-profile" || arg === "--profile");
        return at > 0 && args[at + 1] === profileDir;
      }
      // Without an argv array (macOS, Windows) match the flag and the quoted or bare path.
      const [command = ""] = args;
      const rest = command.split(/\s--?profile\s+/)[1]?.replace(/^"/, "");
      return rest?.startsWith(profileDir) === true && /^("|\s|$)/.test(rest.slice(profileDir.length));
    })
    .map(({ pid }) => pid);
}

/** SIGTERM, then SIGKILL after `graceMs`. Resolves once nothing uses the profile directory. */
export async function killBrowser(profileDir: string, graceMs = 5_000): Promise<number> {
  const pids = await findBrowserPids(profileDir);
  const signal = (name: NodeJS.Signals, targets: number[]) => {
    for (const pid of targets) {
      try {
        process.kill(pid, name);
      } catch {} // already gone
    }
  };
  signal("SIGTERM", pids);
  const deadline = Date.now() + graceMs;
  let alive = pids;
  while (alive.length && Date.now() < deadline) {
    await delay(100);
    alive = await findBrowserPids(profileDir);
  }
  signal("SIGKILL", alive);
  while (alive.length && Date.now() < deadline + 5_000) {
    await delay(100);
    alive = await findBrowserPids(profileDir);
  }
  return pids.length;
}
