// Profile data is moved aside, never deleted: a reset is usually regretted once.
import fs from "node:fs/promises";
import path from "node:path";
import { DATA_DIR } from "./config.js";

/** Returns the new location, or undefined when there was nothing to move. */
export async function trashProfileData(dir: string): Promise<string | undefined> {
  const target = path.join(DATA_DIR, "trash", `${path.basename(dir)}-${Date.now()}`);
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  try {
    await fs.rename(dir, target);
    return target;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}