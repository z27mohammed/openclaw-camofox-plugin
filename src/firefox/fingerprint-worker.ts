// Runs camoufox-js in its own process: it can call process.exit() and reads its install directory from
// the environment at import time. Prints one JSON line. Never downloads: the executable is given and the
// default add-on (which camoufox-js would fetch) is excluded.
import { launchOptions } from "camoufox-js";

const [executablePath, headless] = process.argv.slice(2);
const generate = async (blockWebgl: boolean) =>
  await launchOptions({
    executable_path: executablePath,
    exclude_addons: ["UBO"],
    headless: headless === "true",
    block_webgl: blockWebgl,
    main_world_eval: true,
    i_know_what_im_doing: true,
    env: {},
  } as Parameters<typeof launchOptions>[0]);

// WebGL data needs a native module; without a prebuilt one, no WebGL beats an inconsistent fingerprint.
const options = await generate(false).catch(() => generate(true));
process.stdout.write(
  `${JSON.stringify({ env: options.env, firefoxUserPrefs: options.firefoxUserPrefs })}\n`,
  () => process.exit(0),
);
