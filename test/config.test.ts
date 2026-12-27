import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { loadConfig, parseConfig } from "../src/config.js";
import { notesConfigFromEnv } from "../src/notes.js";

const service = { name: "Website", url: "https://example.org" };
const services = (list: unknown[]) => ({ services: { name: "Atlas", about: "sample services", list } });

test("config accepts all sections and defaults the HTTP status", () => {
  const config = parseConfig(JSON.stringify({
    ...services([{ ...service, expectJson: { status: "ok", count: 2, ready: true } }]),
    homeServer: { name: "Orion" },
    notes: { about: "sample plans", startWith: "TODAY.md in planning", blockedFiles: [] },
  }));
  assert.equal(config.services?.list[0]?.expectStatus, 200);
  assert.deepEqual(config.services?.list[0]?.expectJson, { status: "ok", count: 2, ready: true });
  assert.equal(config.homeServer?.name, "Orion");
  assert.deepEqual(config.notes?.blockedFiles, []);
  assert.deepEqual(parseConfig("{}"), {});
});

for (const [label, input, field] of [
  ["unknown root", { secretMarker: true }, /root.*unknown field/],
  ["unknown section key", { notes: { secretMarker: true } }, /notes.*unknown field/],
  ["unknown service key", services([{ ...service, secretMarker: true }]), /services.list.0.*unknown field/],
  ["invalid URL", services([{ ...service, url: "ftp://secretMarker.test" }]), /url/],
  ["credentials", services([{ ...service, url: "https://secretMarker:password@example.org" }]), /url/],
  ["long name", { homeServer: { name: "secretMarker".repeat(5) } }, /homeServer.name/],
  ["multiline name", { homeServer: { name: "secretMarker\nname" } }, /homeServer.name/],
  ["control", { notes: { about: "secretMarker\u0000" } }, /notes.about/],
  ["long phrase", { notes: { startWith: "x".repeat(201) } }, /notes.startWith/],
  ["empty services", services([]), /services.list/],
  ["too many services", services(Array.from({ length: 31 }, (_, i) => ({ ...service, name: String(i) }))), /services.list/],
  ["duplicate names", services([service, { ...service, name: "WEBSITE" }]), /services.list/],
  ["status", services([{ ...service, expectStatus: 999 }]), /expectStatus/],
  ["JSON value", services([{ ...service, expectJson: { secretMarker: {} } }]), /expectJson/],
  ["JSON array", services([{ ...service, expectJson: [["status", "ok"]] }]), /expectJson/],
  ["JSON path", services([{ ...service, expectJson: { "a..b": true } }]), /expectJson/],
  ["many JSON paths", services([{ ...service, expectJson: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [String(i), true])) }]), /expectJson/],
  ["outer space", { notes: { blockedFiles: ["secretMarker.md "] } }, /blockedFiles/],
  ["leading space", { notes: { blockedFiles: [" secretMarker.md"] } }, /blockedFiles/],
  ["no extension", { notes: { blockedFiles: ["secretMarker"] } }, /blockedFiles/],
  ["only an extension", { notes: { blockedFiles: [".md"] } }, /blockedFiles/],
  ["slash", { notes: { blockedFiles: ["secretMarker/file.md"] } }, /blockedFiles/],
  ["backslash", { notes: { blockedFiles: ["secretMarker\\file.md"] } }, /blockedFiles/],
  ["many blocked files", { notes: { blockedFiles: Array(101).fill("secretMarker.md") } }, /blockedFiles/],
] as const) {
  test(`config refuses ${label} without leaking file contents`, () => {
    assert.throws(() => parseConfig(JSON.stringify(input)), (error: Error) => {
      assert.match(error.message, field);
      assert.doesNotMatch(error.message, /secretMarker/);
      return true;
    });
  });
}

test("config refuses malformed JSON without leaking its contents", () => {
  assert.throws(() => parseConfig('{"secretMarker":'), /^Error: Invalid config file: malformed JSON\.$/);
});

test("default missing file is allowed, explicit missing and invalid files are refused", (t) => {
  const dir = mkdtempSync(join(resolve("test"), "config-temp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => loadConfig({ CONFIG_FILE: join(dir, "missing.json") }), /CONFIG_FILE/);
  const file = join(dir, "invalid.json");
  writeFileSync(file, "secretMarker");
  assert.throws(() => loadConfig({ CONFIG_FILE: file }), /malformed JSON/);
  const module = new URL("../src/config.ts", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--import", pathToFileURL(resolve("node_modules/tsx/dist/loader.mjs")).href, "--input-type=module", "-e",
    `import { loadConfig } from ${JSON.stringify(module)}; console.log(JSON.stringify(loadConfig({})))`], { cwd: dir, encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), "{}");
  const index = resolve("src/index.ts");
  const startup = spawnSync(process.execPath, ["--import", pathToFileURL(resolve("node_modules/tsx/dist/loader.mjs")).href, index], {
    cwd: dir, encoding: "utf8", timeout: 5000,
    env: { MODE: "public", NOTES_REPOS: "sample/planning", NOTES_GITHUB_TOKEN: "fake-token" },
  });
  assert.equal(startup.status, 1, startup.stderr);
  assert.match(startup.stderr, /Set notes.blockedFiles in the config file, or \[\] to allow every Markdown file\./);
});

test("notes require an explicit blocked file list, even if empty", () => {
  const env = { NOTES_REPOS: "sample/planning", NOTES_GITHUB_TOKEN: "fake-key" };
  assert.throws(() => notesConfigFromEnv(env), /Set notes.blockedFiles in the config file, or \[\] to allow every Markdown file\./);
  assert.deepEqual(notesConfigFromEnv(env, [])?.blockedFiles, []);
});

test("an own prototype key is preserved in JSON expectations", () => {
  const config = parseConfig('{"services":{"name":"Atlas","about":"sample","list":[{"name":"API","url":"https://example.org","expectJson":{"__proto__":true}}]}}');
  assert.equal(Object.hasOwn(config.services!.list[0]!.expectJson!, "__proto__"), true);
  assert.equal(config.services!.list[0]!.expectJson!["__proto__"], true);
});
