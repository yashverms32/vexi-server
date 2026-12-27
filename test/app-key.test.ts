import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { appKeyFromEnv, createAppKeyCheck } from "../src/app-key.js";
import { createVexiServer } from "../src/server.js";

const KEY = "fake-app-key-for-tests-only-0123456789";
const HASH = createHash("sha256").update(KEY).digest("hex");
const APP = "vexi-public:3000";
const bearer = { Authorization: `Bearer ${KEY}` };
const calls: [string, boolean | undefined][] = [];
const make = (withKey: boolean) => createVexiServer({
  services: { name: "Atlas", about: "sample services", list: [{ name: "Sample", url: "https://example.org", expectStatus: 200 }] }, servicesOptions: { fetchFn: async () => new Response("ok") }, allowedHosts: ["vexi.test", "claude.ai"],
  accessCheck: async (note) => note === "signed-in",
  appKeyCheck: withKey ? createAppKeyCheck(HASH) : null,
  onToolCall: (tool, fromApp) => calls.push([tool, fromApp]),
});
const servers = [make(true), make(false)];
const ports: number[] = [];
before(async () => {
  for (const server of servers) {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    ports.push((server.address() as AddressInfo).port);
  }
});
after(() => servers.forEach((server) => { server.closeAllConnections(); server.close(); }));

const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "services_status", arguments: {} } });
function send(headers: Record<string, string>, port = ports[0]!) {
  return new Promise<number>((resolve, reject) => {
    request({ host: "127.0.0.1", port, path: "/mcp", method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers } },
    (res) => { res.resume(); res.on("end", () => resolve(res.statusCode!)); }).on("error", reject).end(body);
  });
}

test("the app's key works under the internal name, and the record shows it was the app", async () => {
  calls.length = 0;
  assert.equal(await send({ Host: APP, ...bearer }), 200);
  assert.deepEqual(calls, [["services_status", true]]);
});

test("the app's key is refused from the internet, a web page or another name, and no tool runs", async () => {
  calls.length = 0;
  const attempts: Record<string, string>[] = [
    { Host: "vexi.test", ...bearer },
    { Host: "127.0.0.1", ...bearer },
    { Host: "vexi-public.evil.test", ...bearer },
    { Host: APP, ...bearer, "CF-Connecting-IP": "203.0.113.1" },
    { Host: APP, ...bearer, "Cf-Ray": "abc" },
    { Host: APP, ...bearer, "Cf-Access-Jwt-Assertion": "signed-in" },
    { Host: APP, ...bearer, Origin: "https://claude.ai" },
    { Host: APP, ...bearer, Origin: "http://vexi-public" },
  ];
  for (const headers of attempts) assert.equal(await send(headers), 403, JSON.stringify(headers.Host));
  assert.deepEqual(calls, []);
});

test("wrong, missing and malformed keys are refused, including the stored hash and a Cloudflare sign-in", async () => {
  calls.length = 0;
  for (const value of ["", "Bearer ", KEY, `Bearer ${KEY}x`, `Bearer ${KEY.slice(0, -1)}`, `bearer ${KEY}`, `Bearer  ${KEY}`, `Basic ${KEY}`, `Bearer ${HASH}`]) {
    assert.equal(await send({ Host: APP, Authorization: value }), 403, value.slice(0, 8));
  }
  assert.equal(await send({ Host: APP }), 403);
  assert.deepEqual(calls, []);
});

test("Claude's sign-in still works as before and is recorded as Claude's", async () => {
  calls.length = 0;
  assert.equal(await send({ Host: "vexi.test", "Cf-Access-Jwt-Assertion": "signed-in", Origin: "https://claude.ai" }), 200);
  assert.equal(calls.length, 1);
  assert.notEqual(calls[0]![1], true);
});

test("without the setting the internal name is refused, even with a sign-in", async () => {
  calls.length = 0;
  assert.equal(await send({ Host: APP, ...bearer }, ports[1]!), 403);
  assert.equal(await send({ Host: APP, "Cf-Access-Jwt-Assertion": "signed-in" }, ports[1]!), 403);
  assert.deepEqual(calls, []);
});

test("the setting is optional, and must be a hash rather than the key", () => {
  assert.equal(appKeyFromEnv({}), null);
  assert.equal(appKeyFromEnv({ APP_KEY_SHA256: "  " }), null);
  assert.equal(appKeyFromEnv({ APP_KEY_SHA256: ` ${HASH.toUpperCase()} ` })!({ authorization: `Bearer ${KEY}` }), true);
  for (const bad of [KEY, HASH.slice(1), `${HASH}0`]) {
    assert.throws(() => appKeyFromEnv({ APP_KEY_SHA256: bad }), (error: Error) => /SHA-256/.test(error.message) && !error.message.includes(bad));
  }
});
