import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { notesConfigFromEnv, NotesStore } from "../src/notes.js";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const config = { blockedFiles: ["secrets.md", "private.md", "hidden.md"], repos: ["sample/planning", "sample/workspace"], token: "sample-not-real" };
const shaFor = (content: string) => createHash("sha1").update(content).digest("hex");

function file(path: string, content: string, mode = "100644", type = "blob", size = Buffer.byteLength(content)) {
  return { path, content, mode, type, size, sha: shaFor(content) };
}
type File = ReturnType<typeof file>;

/** Mutable fake GitHub replies let tests simulate pushes, outages and time passing. */
function fixture(initial: File[] = [], personal: File[] = []) {
  const files: Record<string, File[]> = { "planning": initial, "workspace": personal };
  const requests: string[] = [];
  const failures = new Map<string, () => Response>();
  const truncated = new Set<string>();
  let now = NOW;
  let active = 0;
  let maxActive = 0;
  const store = new NotesStore(config, {
    now: () => now,
    fetchFn: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, "https://api.github.com");
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "manual");
      assert.ok(init?.signal);
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("Authorization"), `Bearer ${config.token}`);
      assert.equal(headers.get("Accept"), "application/vnd.github+json");
      assert.equal(headers.get("X-GitHub-Api-Version"), "2022-11-28");
      assert.equal(headers.get("User-Agent"), "vexi");
      const repo = url.pathname.split("/")[3]!;
      const endpoint = url.pathname.split("/").slice(5).join("/");
      const key = `${repo}/${endpoint}`;
      requests.push(key);
      const failure = failures.get(key);
      if (failure) return failure();
      if (endpoint === "trees/HEAD") {
        assert.equal(url.search, "?recursive=1");
        return Response.json({ truncated: truncated.has(repo), tree: files[repo]!.map(({ content, ...entry }) => entry) });
      }
      const found = files[repo]!.find((entry) => endpoint === `blobs/${entry.sha}`);
      assert.ok(found, `Unexpected request ${key}`);
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      return Response.json({ encoding: "base64", content: Buffer.from(found.content).toString("base64") });
    },
  });
  return {
    store, files, requests, failures, truncated,
    advance: (ms: number) => { now += ms; },
    maxActive: () => maxActive,
  };
}

test("settings: both or neither, strict repo names, and unique short names", () => {
  assert.equal(notesConfigFromEnv({}), null);
  assert.equal(notesConfigFromEnv({ NOTES_REPOS: " ", NOTES_GITHUB_TOKEN: "" }), null);
  assert.deepEqual(notesConfigFromEnv({ NOTES_REPOS: " sample/planning, sample/workspace ", NOTES_GITHUB_TOKEN: config.token }, config.blockedFiles), config);
  for (const names of [undefined, "sample/one, other/ONE", "https://github.com/sample/one", "sample/../one", "sample/..", "sample/.", "sample/one?x", "sample/one,", "sample//one", "sample/one#x", "bad--owner/one"]) {
    assert.throws(() => notesConfigFromEnv({ NOTES_REPOS: names, NOTES_GITHUB_TOKEN: config.token }, config.blockedFiles), (error: Error) => {
      assert.match(error.message, /NOTES_REPOS/);
      assert.ok(!error.message.includes(config.token));
      return true;
    });
  }
  assert.throws(() => notesConfigFromEnv({ NOTES_REPOS: "sample/one" }), /both/);
});

test("only allowed regular Markdown files are downloaded, searched or read", async () => {
  const excluded = config.blockedFiles.flatMap((name) => [file(name.toUpperCase(), `secret ${name}`), file(`nested/deeper/${name.toLowerCase()}`, `nested secret ${name}`)]);
  const good = file("folder/Good.MD", "# Allowed\nsecret plan");
  const executable = file("exec.md", "secret executable", "100755");
  const fake = fixture([...excluded, good, executable, file("link.md", "secret symlink", "120000"),
    file("plain.txt", "secret plain"), file("huge.md", "secret huge", "100644", "blob", 200 * 1024 + 1),
    file("tree.md", "secret tree", "040000", "tree")]);
  const result = await fake.store.search("secret");
  assert.deepEqual(result.results.map((note) => note.path).sort(), ["exec.md", "folder/Good.MD"]);
  assert.deepEqual(fake.requests.filter((key) => key.includes("/blobs/")).sort(), [good, executable].map((entry) => `planning/blobs/${entry.sha}`).sort());
  const missing = await fake.store.read("planning", "unknown.md");
  for (const entry of excluded) assert.deepEqual(await fake.store.read("planning", entry.path), missing);
  assert.equal((await fake.store.read("PLANNING", "FOLDER/good.md")).note?.content, good.content);
});

test("refreshes after 60 seconds, only fetching new SHAs and forgetting removed ones", async () => {
  const keep = file("keep.md", "keep plan");
  const old = file("change.md", "old plan");
  const removed = file("removed.md", "removed plan");
  const fake = fixture([keep, old, removed]);
  await fake.store.warm();
  const initial = fake.requests.length;
  const changed = file("change.md", "new plan");
  fake.files["planning"] = [file("renamed.md", keep.content), changed];
  fake.advance(59_999);
  assert.equal((await fake.store.read("planning", "change.md")).note?.content, old.content);
  assert.equal(fake.requests.length, initial);
  fake.advance(1);
  assert.equal((await fake.store.read("planning", "change.md")).note?.content, changed.content);
  assert.deepEqual(fake.requests.slice(initial), ["planning/trees/HEAD", `planning/blobs/${changed.sha}`]);
  assert.equal((await fake.store.read("planning", "removed.md")).note, null);
  assert.equal((await fake.store.read("planning", "renamed.md")).note?.content, keep.content);
  fake.files["planning"]!.push(removed);
  fake.advance(60_000);
  await fake.store.read("planning", "removed.md");
  assert.equal(fake.requests.filter((key) => key.endsWith(removed.sha)).length, 2);
});

test("warm, search and read share refreshes and at most eight downloads across repos", async () => {
  const entries = Array.from({ length: 12 }, (_, index) => file(`${index}.md`, `plan #${index}`));
  const fake = fixture(entries, entries.map((entry) => file(entry.path, `personal ${entry.content}`)));
  const [warm, search, read] = await Promise.all([fake.store.warm(), fake.store.search("plan"), fake.store.read("planning", "0.md")]);
  assert.deepEqual(warm, { repos: 2, failed: 0, notes: 24 });
  assert.equal(search.results.length, 8);
  assert.equal(read.note?.content, entries[0]!.content);
  assert.equal(fake.requests.filter((key) => key.includes("/trees/")).length, 2);
  assert.equal(fake.requests.filter((key) => key.includes("/blobs/")).length, 24);
  assert.equal(fake.maxActive(), 8);
});

test("a failed blob refresh keeps the whole previous copy, reports the last check and backs off", async () => {
  const fake = fixture([file("a.md", "old plan a"), file("b.md", "old plan b")]);
  await fake.store.warm();
  const broken = file("b.md", "new plan b");
  fake.files["planning"] = [file("a.md", "new plan a"), broken];
  fake.failures.set(`planning/blobs/${broken.sha}`, () => new Response(config.token, { status: 503 }));
  fake.advance(60_000);
  const result = await fake.store.search("plan");
  assert.equal(result.repos[0]!.state, "stale");
  assert.equal(result.repos[0]!.checkedAt, new Date(NOW).toISOString());
  assert.match(result.summary, /planning:.*HTTP 503.*out of date/);
  assert.ok(result.results.every((note) => note.excerpt.includes("old")));
  assert.equal((await fake.store.read("planning", "a.md")).note?.content, "old plan a");
  const count = fake.requests.length;
  fake.advance(14_999);
  await fake.store.warm();
  assert.equal(fake.requests.length, count);
  fake.failures.clear();
  fake.advance(45_001);
  assert.equal((await fake.store.read("planning", "a.md")).note?.content, "new plan a");
});

test("one missing repo does not stop the other from working, and truncated listings fail", async () => {
  const fake = fixture([file("one.md", "plan one")], [file("two.md", "plan two")]);
  fake.truncated.add("planning");
  const result = await fake.store.search("plan");
  assert.deepEqual(result.results.map((note) => note.repo), ["workspace"]);
  assert.match(result.summary, /planning:.*incomplete listing/);
  assert.equal(result.repos[0]!.state, "unavailable");
  assert.equal(result.repos[0]!.checkedAt, null);
  assert.match((await fake.store.read("planning", "one.md")).summary, /incomplete listing/);
  assert.ok(!fake.requests.some((key) => key.startsWith("planning/blobs/")));
  fake.advance(60_000);
  fake.truncated.clear();
  await fake.store.warm();
  fake.advance(60_000);
  fake.truncated.add("planning");
  assert.equal((await fake.store.read("planning", "one.md")).repo?.state, "stale");
});

for (const [label, reply, expected] of [
  ["401", () => new Response(config.token, { status: 401 }), /refused Vexi's key/],
  ["403", () => new Response(config.token, { status: 403 }), /refused Vexi's key/],
  ["404", () => new Response(config.token, { status: 404 }), /cannot see it/],
  ["redirect", () => new Response(config.token, { status: 302 }), /HTTP 302/],
  ["timeout", () => { throw new DOMException(config.token, "TimeoutError"); }, /in time/],
  ["offline", () => { throw new Error(config.token); }, /could not connect/],
  ["bad JSON", () => new Response(config.token), /expected form/],
  ["wrong shape", () => Response.json({ tree: config.token }), /expected form/],
] as const) {
  test(`GitHub ${label} gives safe, readable failures`, async () => {
    const fake = fixture();
    fake.failures.set("planning/trees/HEAD", reply);
    const result = await fake.store.read("planning", "note.md");
    assert.match(result.summary, expected);
    assert.ok(!JSON.stringify(result).includes(config.token));
    assert.equal(result.repo?.state, "unavailable");
  });
}

test("search favours distinct terms, names and headings, and downranks archive notes", async () => {
  const fake = fixture([
    file("launch-plan.md", "# Current plan\nLaunch details"),
    file("archive/launch-plan.md", "# Current plan\nLaunch details"),
    file("heading.md", "# Launch plan\nDetails"),
    file("body.md", "# Details\nHere is the launch plan"),
    file("launch.md", "# Launch only"),
    file("filler.md", "# What is my the"),
    file("long.md", `# Details\n${"x".repeat(400)} launch plan ${"y".repeat(400)}`),
  ]);
  const { results } = await fake.store.search("What is my LAUNCH plan launch?");
  assert.equal(results[0]!.path, "launch-plan.md");
  const paths = results.map((note) => note.path);
  assert.ok(paths.indexOf("heading.md") < paths.indexOf("body.md"));
  assert.ok(paths.indexOf("body.md") < paths.indexOf("launch.md"));
  assert.ok(paths.indexOf("launch-plan.md") < paths.indexOf("archive/launch-plan.md"));
  assert.ok(!paths.includes("filler.md"));
  const long = results.find((note) => note.path === "long.md")!;
  assert.match(long.excerpt, /launch plan/);
  assert.ok(long.excerpt.length <= 300);
  assert.equal((await fake.store.search("what is my the")).results[0]!.path, "filler.md");
  assert.deepEqual((await fake.store.search("x".repeat(200) + " launch")).results.map((note) => note.path), ["long.md"]);
});

test("read parts join exactly, including line breaks, long lines and Unicode", async () => {
  const content = "# Big note\r\n" + "line\r\n".repeat(3500) + "a".repeat(19_999) + "😀" + "b".repeat(21_000);
  const fake = fixture([file("Big.md", content), file("big.md", "different"), file("empty.md", "")]);
  const first = (await fake.store.read("planning", "Big.md")).note!;
  assert.equal(first.part, 1);
  assert.equal(first.title, "Big note");
  assert.ok(first.content.endsWith("\n"));
  const parts = [first.content];
  for (let part = 2; part <= first.totalParts; part++) {
    const result = (await fake.store.read("planning", "Big.md", part)).note!;
    assert.equal(result.part, part);
    assert.equal(result.totalParts, first.totalParts);
    assert.ok(result.content.length <= 20_000);
    parts.push(result.content);
  }
  assert.equal(parts.join(""), content);
  assert.equal((await fake.store.read("planning", "big.md")).note?.content, "different");
  assert.equal((await fake.store.read("planning", "BIG.MD")).note, null);
  assert.equal((await fake.store.read("planning", "empty.md")).note?.content, "");
  assert.match((await fake.store.read("planning", "Big.md", first.totalParts + 1)).summary, /Choose a part/);
  const count = fake.requests.length;
  for (const path of ["../Big.md", "./Big.md", "/Big.md", "folder/../Big.md", "%2e%2e/Big.md", "https://evil.test/Big.md", "missing.md"]) {
    assert.match((await fake.store.read("planning", path)).summary, /no such note/);
  }
  assert.match((await fake.store.read("unknown", "Big.md")).summary, /Use one of these: planning, workspace\./);
  assert.equal(fake.requests.length, count);
});

test("a repo name said aloud finds its repo, but never a guess between two", async () => {
  const store = new NotesStore({ ...config, repos: ["sample/Tech-Dev", "sample/my_app", "sample/my-app"] }, {
    fetchFn: async (input) => String(input).includes("/trees/")
      ? Response.json({ truncated: false, tree: [{ path: "TODAY.md", mode: "100644", type: "blob", size: 5, sha: shaFor("today") }] })
      : Response.json({ encoding: "base64", content: Buffer.from("today").toString("base64") }),
  });
  for (const name of ["Tech Dev", "tech dev", "TechDev", "Tech-Dev"]) assert.equal((await store.read(name, "TODAY.md")).repo?.repo, "Tech-Dev");
  assert.equal((await store.read("my-app", "TODAY.md")).repo?.repo, "my-app");
  const unsure = await store.read("my app", "TODAY.md");
  assert.equal(unsure.note, null);
  assert.match(unsure.summary, /Use one of these: Tech-Dev, my_app, my-app\./);
});
