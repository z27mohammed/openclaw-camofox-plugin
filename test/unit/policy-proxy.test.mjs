import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { after, before, test } from "node:test";
import { PolicyProxy } from "../../dist/firefox/policy-proxy.js";
import { startPrivateServer, startSite } from "../site.mjs";

let site, secret, proxy, policy;
before(async () => {
  site = await startSite();
  secret = await startPrivateServer();
  proxy = new PolicyProxy(() => policy);
  await proxy.start();
});
after(async () => {
  await proxy.stop();
  await site.close();
  await secret.close();
});

const auth = () =>
  `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}`;

function get(url, headers = { "proxy-authorization": auth() }) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port: proxy.port, path: url, headers: { host: new URL(url).host, ...headers } }, (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk)).on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      })
      .on("error", reject);
  });
}

function connect(target, authorization = auth()) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxy.port, "127.0.0.1", () =>
      socket.write(`CONNECT ${target} HTTP/1.1\r\nhost: ${target}\r\n${authorization ? `proxy-authorization: ${authorization}\r\n` : ""}\r\n`),
    );
    socket.once("data", (data) => {
      resolve(Number(/HTTP\/1.1 (\d+)/.exec(data)[1]));
      socket.destroy();
    });
    socket.once("error", reject);
  });
}

test("private addresses are refused by default, over HTTP and CONNECT", async () => {
  policy = {};
  for (const host of [
    `127.0.0.2:${secret.port}`,
    `localhost:${secret.port}`,
    `[::1]:${secret.port}`,
    `[::ffff:127.0.0.2]:${secret.port}`,
    "169.254.169.254:80",
    "10.0.0.1:80",
    "192.168.1.1:80",
    "100.64.0.1:80",
    "0.0.0.0:80",
    `2130706434:${secret.port}`, // 127.0.0.2 as one decimal number
    `0x7f.0.0.2:${secret.port}`,
    "metadata.google.internal:80",
  ]) {
    assert.equal(await connect(host), 403, `CONNECT ${host}`);
    const response = await get(`http://${host}/`);
    assert.equal(response.status, 403, `GET ${host}`);
    assert.equal(response.headers["x-openclaw-ssrf-blocked"], "1");
  }
  assert.deepEqual(secret.hits, []);
});

test("an allowed hostname passes, its neighbours do not", async () => {
  policy = { allowedHostnames: ["127.0.0.1"] };
  assert.equal((await get(`${site.url}/`)).status, 200);
  assert.equal(await connect(`127.0.0.1:${site.port}`), 200);
  assert.equal((await get(secret.url)).status, 403);
  assert.deepEqual(secret.hits, []);
});

test("policy changes apply to the next connection", async () => {
  policy = { dangerouslyAllowPrivateNetwork: true };
  assert.equal((await get(`${site.url}/`)).status, 200);
  policy = {};
  assert.equal((await get(`${site.url}/`)).status, 403);
});

test("requests without the proxy password are refused", async () => {
  policy = { dangerouslyAllowPrivateNetwork: true };
  assert.equal((await get(`${site.url}/`, {})).status, 407);
  assert.equal(await connect(`127.0.0.1:${site.port}`, null), 407);
  assert.equal(await connect(`127.0.0.1:${site.port}`, "Basic b3BlbmNsYXc6d3Jvbmc="), 407);
});

test("it listens on loopback only and never forwards its own credentials", async () => {
  policy = { dangerouslyAllowPrivateNetwork: true };
  const { body } = await get(`${site.url}/echo-headers`);
  assert.ok(!body.includes("proxy-authorization"));
  assert.ok(!body.includes(proxy.password));
  await assert.rejects(
    new Promise((resolve, reject) => {
      net.connect(proxy.port, "127.0.0.3").once("connect", resolve).once("error", reject);
    }),
  );
});

test("a site cannot fake a policy block", async () => {
  policy = { dangerouslyAllowPrivateNetwork: true };
  const fake = http.createServer((_q, r) => r.setHeader("x-openclaw-ssrf-blocked", "1").end("x"));
  await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
  const response = await get(`http://127.0.0.1:${fake.address().port}/`);
  fake.close();
  assert.equal(response.headers["x-openclaw-ssrf-blocked"], undefined);
});
