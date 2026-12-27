import assert from "node:assert/strict";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { accessConfigFromEnv, createAccessCheck } from "../src/access.js";
import { createVexiServer } from "../src/server.js";

const config = {
  publicHost: "vexi.test",
  teamDomain: "sample.cloudflareaccess.com",
  audience: "vexi-app",
  emails: ["Owner@example.org"],
};
// Made-up keys: "ours" plays Cloudflare, "theirs" plays a forger using the same key name.
const ours = await generateKeyPair("RS256");
const theirs = await generateKeyPair("RS256");
const keys = createLocalJWKSet({
  keys: [{ ...(await exportJWK(ours.publicKey)), kid: "k1", alg: "RS256" }],
});
const check = createAccessCheck(config, keys);

interface NoteOptions {
  email?: string;
  audience?: string;
  issuer?: string;
  expires?: string;
  key?: CryptoKey;
}
function note(options: NoteOptions = {}) {
  const { email = "owner@example.org", audience = config.audience, issuer = `https://${config.teamDomain}`, expires = "5m", key = ours.privateKey } = options;
  return new SignJWT({ email })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setExpirationTime(expires)
    .sign(key);
}

test("the owner's sign-in is accepted", async () => {
  assert.equal(await check(await note()), true);
});

for (const [label, options] of [
  ["someone else's account", { email: "stranger@example.org" }],
  ["a forged signature", { key: theirs.privateKey }],
  ["an expired sign-in", { expires: "-1m" }],
  ["a sign-in for another app", { audience: "other-app" }],
  ["another Cloudflare team", { issuer: "https://evil.cloudflareaccess.com" }],
] as [string, NoteOptions][]) {
  test(`refused: ${label}`, async () => {
    assert.equal(await check(await note(options)), false);
  });
}

test("refused: no sign-in, nonsense, and an unsigned note", async () => {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${part({ alg: "none" })}.${part({
    email: "owner@example.org", iss: `https://${config.teamDomain}`, aud: config.audience, exp: 9999999999,
  })}.`;
  for (const bad of [undefined, "", "nonsense", unsigned]) assert.equal(await check(bad), false);
});

test("refused: a correctly signed note with no expiry or no email", async () => {
  const base = () =>
    new SignJWT({})
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(`https://${config.teamDomain}`)
      .setAudience(config.audience);
  assert.equal(await check(await base().setExpirationTime("5m").sign(ours.privateKey)), false);
  const noExpiry = new SignJWT({ email: "owner@example.org" })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(`https://${config.teamDomain}`)
    .setAudience(config.audience);
  assert.equal(await check(await noExpiry.sign(ours.privateKey)), false);
});

test("refused when Cloudflare's keys can't be fetched", async () => {
  const broken = createAccessCheck(config, async () => {
    throw new Error("offline");
  });
  assert.equal(await broken(await note()), false);
});

const calls: string[] = [];
const vexi = createVexiServer({
  services: { name: "Atlas", about: "sample services", list: [{ name: "Sample", url: "https://example.org", expectStatus: 200 }] }, servicesOptions: { fetchFn: async () => new Response("ok") },
  allowedHosts: [config.publicHost, "claude.ai"],
  accessCheck: check,
  onToolCall: (tool) => calls.push(tool),
});
let port: number;
before(async () => {
  await new Promise<void>((resolve) => vexi.listen(0, "127.0.0.1", resolve));
  port = (vexi.address() as AddressInfo).port;
});
after(() => {
  vexi.closeAllConnections();
  vexi.close();
});

const toolCall = JSON.stringify({
  jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "services_status", arguments: {} },
});
function send(method: string, path: string, headers: Record<string, string | string[]> = {}, onPort = port) {
  return new Promise<number>((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1", port: onPort, path, method,
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode!);
      },
    ).on("error", reject);
    req.end(method === "POST" ? toolCall : undefined);
  });
}

test("over HTTP: a real tool call without a valid sign-in never runs the tool", async () => {
  const good = await note();
  const attempts: [string, string, Record<string, string | string[]>][] = [
    ["POST", "/mcp", {}],
    ["GET", "/mcp", {}],
    ["DELETE", "/mcp", {}],
    ["POST", "/mcp?a=/health", {}],
    // The right note in the wrong place, and two notes at once.
    ["POST", "/mcp", { Authorization: `Bearer ${good}` }],
    ["POST", "/mcp", { Cookie: `CF_Authorization=${good}` }],
    ["POST", "/mcp", { "Cf-Access-Jwt-Assertion": [good, good] }],
  ];
  for (const [method, path, headers] of attempts) {
    assert.equal(await send(method, path, headers), 403, `${method} ${path}`);
  }
  assert.deepEqual(calls, []);
});

test("over HTTP: an unexpected error answers 500 and Vexi keeps running", async (t) => {
  const broken = createVexiServer({
    accessCheck: async () => {
      throw new Error("unexpected");
    },
  });
  await new Promise<void>((resolve) => broken.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    broken.closeAllConnections();
    broken.close();
  });
  const brokenPort = (broken.address() as AddressInfo).port;
  assert.equal(await send("POST", "/mcp", {}, brokenPort), 500);
  assert.equal(await send("GET", "/health", {}, brokenPort), 200);
});

test("over HTTP: a signed-in client can use the tools, and the call is recorded", async () => {
  // Sent the way Claude's servers and Cloudflare would.
  const headers = { "Cf-Access-Jwt-Assertion": await note(), Origin: "https://claude.ai" };
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers } }),
  );
  await client.callTool({ name: "services_status", arguments: {} });
  await client.close();
  assert.deepEqual(calls, ["services_status"]);
});

test("settings: all or none, and a real team name", () => {
  const full = {
    PUBLIC_HOST: "vexi.test",
    ACCESS_TEAM_DOMAIN: "sample.cloudflareaccess.com",
    ACCESS_AUD: "tag",
    ACCESS_EMAILS: "a@example.org, b@example.org",
  };
  assert.equal(accessConfigFromEnv({}), null);
  assert.deepEqual(accessConfigFromEnv(full)?.emails, ["a@example.org", "b@example.org"]);
  for (const name of Object.keys(full)) {
    assert.throws(() => accessConfigFromEnv({ ...full, [name]: "" }), /all of/, name);
  }
  assert.throws(() => accessConfigFromEnv({ ...full, ACCESS_TEAM_DOMAIN: "https://evil.example" }), /cloudflareaccess/);
});
