import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { installPinned, locateBrowser, PINS } from "../../dist/firefox/install.js";

const work = fs.mkdtempSync(path.join(os.tmpdir(), "install-"));
let server, archive, requests = 0;
before(async () => {
  fs.mkdirSync(path.join(work, "src/firefox"), { recursive: true });
  fs.writeFileSync(path.join(work, "src/firefox/firefox"), "#!/bin/sh\n");
  execFileSync("tar", ["-cf", path.join(work, "browser.tar"), "-C", path.join(work, "src"), "firefox"]);
  archive = fs.readFileSync(path.join(work, "browser.tar"));
  server = http.createServer((_req, res) => {
    requests += 1;
    res.end(archive);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
});
after(() => {
  server.close();
  fs.rmSync(work, { recursive: true, force: true });
});
const pin = (sha256) => ({
  version: "1.0",
  url: `http://127.0.0.1:${server.address().port}/browser.tar`,
  sha256,
  bytes: archive.length,
  executable: "firefox/firefox",
});

test("a wrong checksum installs nothing and leaves nothing behind", async () => {
  const target = path.join(work, "bad/browser");
  await assert.rejects(installPinned(pin("0".repeat(64)), target), /Checksum mismatch/);
  assert.deepEqual(fs.readdirSync(path.dirname(target)), []);
});

test("a matching checksum installs, and a second install does not download again", async () => {
  const target = path.join(work, "good/browser");
  const good = pin(createHash("sha256").update(archive).digest("hex"));
  const executable = await installPinned(good, target);
  assert.ok(fs.existsSync(executable));
  const before = requests;
  assert.equal(await installPinned(good, target), executable);
  assert.equal(requests, before);
});

test("every pin is https with a full sha256", () => {
  for (const pins of Object.values(PINS)) {
    for (const entry of Object.values(pins)) {
      assert.match(entry.url, /^https:\/\//);
      assert.match(entry.sha256, /^[0-9a-f]{64}$/);
      assert.ok(entry.bytes > 1e6);
    }
  }
});

test("a configured but missing executable is reported, not replaced", () => {
  assert.equal(locateBrowser({ kind: "camoufox", executablePath: "/nope/camoufox" }), null);
});
