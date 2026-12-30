// Outlives the Gateway just long enough to stop its browser. The Gateway holds our stdin open; when it
// dies for any reason, including SIGKILL, the pipe closes and the browser for this profile is stopped.
import { killBrowser } from "./processes.js";

const profileDir = process.argv[2];
if (!profileDir) {
  process.exit(2);
}
process.stdin.resume();
process.stdin.once("close", () => {
  void killBrowser(profileDir).finally(() => process.exit(0));
});
process.stdin.once("error", () => process.stdin.destroy());
