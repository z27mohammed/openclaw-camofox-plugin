// `openclaw browser ...`: the bundled subcommands (vendored, unchanged) plus `install`.
import { createInterface } from "node:readline/promises";
import type { Command } from "commander";
import { addGatewayClientOptions } from "openclaw/plugin-sdk/gateway-runtime";
import { danger, defaultRuntime } from "openclaw/plugin-sdk/runtime-env";
import type { BrowserParentOpts } from "./bundled/cli/browser-cli-shared.js";
import { resolveBrowserLazySubcommand } from "./cli-output-mode.js";
import type { BrowserKind } from "./firefox/config.js";

type Register = (browser: Command, parentOpts: () => BrowserParentOpts) => Promise<void>;

async function runInstall(kind: string | undefined, options: { yes?: boolean }) {
  const { currentPin, installDir, installPinned, locateBrowser } = await import(
    "./firefox/install.js"
  );
  const { findProfile, resolveConfig } = await import("./firefox/config.js");
  const wanted = kind ?? findProfile(resolveConfig()).kind;
  if (wanted !== "camoufox" && wanted !== "firefox") {
    throw new Error(`Unknown browser "${wanted}". Use camoufox or firefox.`);
  }
  const browser: BrowserKind = wanted;
  const pin = currentPin(browser);
  if (!pin) {
    throw new Error(
      `No pinned ${browser} build for ${process.platform}-${process.arch}. ${
        browser === "firefox"
          ? "Install Firefox from mozilla.org; it is found automatically."
          : "Set executablePath in the plugin config."
      }`,
    );
  }
  const existing = locateBrowser({ kind: browser });
  if (existing?.source === "installed") {
    defaultRuntime.log(`${browser} ${pin.version} is already installed: ${existing.path}`);
    return;
  }
  const target = installDir(browser, pin.version);
  defaultRuntime.log(
    [
      `This downloads ${browser} ${pin.version} (${Math.round(pin.bytes / 1e6)} MB)`,
      `  from   ${pin.url}`,
      `  sha256 ${pin.sha256}`,
      `  to     ${target}`,
    ].join("\n"),
  );
  if (!options.yes) {
    if (!process.stdin.isTTY) {
      throw new Error("Not downloading without confirmation. Re-run with --yes to accept.");
    }
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await prompt.question("Download and install it? [y/N] ");
    prompt.close();
    if (!/^y(es)?$/i.test(answer.trim())) {
      defaultRuntime.log("Nothing was downloaded.");
      return;
    }
  }
  let shown = 0;
  const executable = await installPinned(pin, target, (received) => {
    const percent = Math.floor((received / pin.bytes) * 10) * 10;
    if (percent > shown) {
      shown = percent;
      defaultRuntime.log(`  ${percent}%`);
    }
  });
  defaultRuntime.log(`Checksum verified. Installed ${browser} ${pin.version}: ${executable}`);
}

const install: Register = async (browser) => {
  browser
    .command("install [browser]")
    .description("Download a pinned Camoufox or Firefox build (asks first)")
    .option("--yes", "Accept the download without a prompt", false)
    .action(async (kind: string | undefined, options: { yes?: boolean }) => {
      try {
        await runInstall(kind, options);
      } catch (error) {
        defaultRuntime.error(danger((error as Error).message));
        defaultRuntime.exit(1);
      }
    });
};

// Each group loads only when one of its commands runs, or for --help.
const GROUPS: [commands: string, register: Register][] = [
  ["install", install],
  [
    "status start stop reset-profile tabs tab open focus close profiles system-profiles import-profile create-profile delete-profile doctor",
    async (...args) =>
      (await import("./bundled/cli/browser-cli-manage.js")).registerBrowserManageCommands(...args),
  ],
  [
    "screenshot snapshot",
    async (...args) =>
      (await import("./bundled/cli/browser-cli-inspect.js")).registerBrowserInspectCommands(
        ...args,
      ),
  ],
  [
    "navigate resize click click-coords type press hover scrollintoview drag select upload waitfordownload download dialog fill wait evaluate batch",
    async (...args) =>
      (
        await import("./bundled/cli/browser-cli-actions-input/register.js")
      ).registerBrowserActionInputCommands(...args),
  ],
  [
    "console pdf responsebody",
    async (...args) =>
      (
        await import("./bundled/cli/browser-cli-actions-observe.js")
      ).registerBrowserActionObserveCommands(...args),
  ],
  [
    "highlight errors requests trace",
    async (...args) =>
      (await import("./bundled/cli/browser-cli-debug.js")).registerBrowserDebugCommands(...args),
  ],
  [
    "cookies storage set",
    async (...args) =>
      (await import("./bundled/cli/browser-cli-state.js")).registerBrowserStateCommands(...args),
  ],
];

export async function registerBrowserCli(program: Command, argv: string[] = process.argv) {
  const browser = program
    .command("browser")
    .description("Manage OpenClaw's dedicated browser (Camoufox/Firefox)")
    .option("--browser-profile <name>", "Browser profile name (default from config)")
    .option("--json", "Output machine-readable JSON", false)
    .action(() => {
      const message = 'Missing subcommand. Try: "openclaw browser status"';
      if (browser.opts<BrowserParentOpts>().json) {
        throw new Error(message);
      }
      browser.outputHelp();
      defaultRuntime.error(danger(message));
      defaultRuntime.exit(1);
    });
  addGatewayClientOptions(browser);
  const parentOpts = () => browser.opts<BrowserParentOpts>();
  const subcommand = resolveBrowserLazySubcommand(argv);
  const wanted = GROUPS.filter(([commands]) => commands.split(" ").includes(subcommand ?? ""));
  for (const [, register] of wanted.length ? wanted : GROUPS) {
    await register(browser, parentOpts);
  }
}
