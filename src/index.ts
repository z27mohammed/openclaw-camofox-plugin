// Replaces OpenClaw's bundled browser plugin with Firefox. Heavy modules load on first use, so an idle
// Gateway pays for neither Playwright nor a browser.
import { definePluginEntry, type OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { isBrowserMachineOutput } from "./cli-output-mode.js";
import { lifecycle } from "./firefox/lifecycle.js";
import { createBrowserTool } from "./tool.js";

function register(api: OpenClawPluginApi) {
  api.registerCli(
    async ({ program }) => {
      const { registerBrowserCli } = await import("./cli.js");
      await registerBrowserCli(program);
    },
    {
      commands: ["browser"],
      descriptors: [
        {
          name: "browser",
          description: "Manage OpenClaw's dedicated browser (Camoufox/Firefox)",
          hasSubcommands: true,
          machineOutput: isBrowserMachineOutput,
        },
      ],
    },
  );
  api.registerTool(createBrowserTool, { name: "browser", workspaceAccess: false });
  api.registerGatewayMethod(
    "browser.request",
    async (options) => await (await import("./gateway.js")).handleBrowserRequest(options),
    { scope: "operator.admin" },
  );
  // auth "plugin": the one-time ticket from POST /screencast (operator.admin) is the credential.
  api.registerHttpRoute({
    path: "/browser/screencast",
    auth: "plugin",
    match: "exact",
    handler: (_req, res) => {
      res.writeHead(426, { "Content-Type": "text/plain" });
      res.end("Upgrade Required: connect the browser screencast over WebSocket.");
    },
    handleUpgrade: async (req, socket, head) =>
      await (await import("./firefox/screencast.js")).handleScreencastUpgrade(req, socket, head),
  });
  api.on("session_end", async (event) => {
    if (event.sessionKey && event.reason !== "compaction") {
      await lifecycle.runtime?.closeSessionTabs(event.sessionKey);
    }
  });
  api.registerService({
    id: "browser-control",
    start: () => lifecycle.runtime?.startRuntime(), // only after a reload; the runtime starts itself
    stop: async () => await lifecycle.runtime?.stopRuntime(),
  });
}

export default definePluginEntry({
  id: "openclaw-camofox-plugin",
  name: "Firefox Browser",
  description: "Replaces the bundled browser with Camoufox or stock Firefox",
  // Both are read on every request, so edits apply at once and need no plugin or Gateway restart.
  reload: { noopPrefixes: ["browser", "plugins.entries.openclaw-camofox-plugin.config"] },
  register,
});