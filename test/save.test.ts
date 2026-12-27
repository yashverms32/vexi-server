import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { notesConfigFromEnv, NotesStore } from "../src/notes.js";

const READ_TOKEN = "fake-read-token-for-test";
const SAVE_TOKEN = "fake-save-token-for-test";
const DISPATCH_TOKEN = "fake-dispatch-token-for-test";
const DISPATCH_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_Fake123/fire";
const dispatchEnv = { DISPATCH_URL, DISPATCH_TOKEN };
const NOW = Date.parse("2026-12-24T12:34:56Z");
const env = { NOTES_REPOS: "sample/reference", NOTES_GITHUB_TOKEN: READ_TOKEN, SAVE_REPO: "sample/inbox", SAVE_GITHUB_TOKEN: SAVE_TOKEN };

function file(path: string, content: string) {
  return { path, content, type: "blob", mode: "100644", size: Buffer.byteLength(content), sha: createHash("sha1").update(content).digest("hex") };
}
type File = ReturnType<typeof file>;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const PROJECTS = "# Projects\n\nNotes for people.\n\n## Book Club\n- Also called: read, book reading\n- About: Reading work.\n\n## Garden\n";
const withProjects = () => [file("projects.md", PROJECTS)];

function fixture(initial: File[] = [], time = NOW, settings: NodeJS.ProcessEnv = env) {
  const files: Record<string, File[]> = { reference: [file("reference.md", "# Reference\nExisting reference note")], inbox: initial };
  const saved: File[] = [];
  const historical: File[] = [];
  const requests: { method: string; url: string; body?: string }[] = [];
  const fake = {
    files, saved, requests, now: time, lag: false,
    list: undefined as undefined | (() => Response | Promise<Response>),
    put: undefined as undefined | (() => Response | Promise<Response>),
    fire: undefined as undefined | (() => Response | Promise<Response>),
  };
  const store = new NotesStore(notesConfigFromEnv(settings, [])!, {
    now: () => fake.now,
    fetchFn: async (input, init) => {
      const url = new URL(String(input));
      if (url.origin === "https://api.anthropic.com") {
        assert.equal(url.href, DISPATCH_URL);
        assert.equal(init?.method, "POST");
        assert.equal(init?.body, "{}");
        assert.equal(init?.redirect, "manual");
        assert.ok(init?.signal);
        const headers = new Headers(init?.headers);
        assert.equal(headers.get("Authorization"), `Bearer ${DISPATCH_TOKEN}`);
        assert.equal(headers.get("anthropic-version"), "2026-10-21");
        assert.equal(headers.get("Content-Type"), "application/json");
        requests.push({ method: "POST", url: url.href, body: init?.body as string });
        return fake.fire ? fake.fire() : Response.json({ type: "routine_fire", session_id: "fake-session-id" });
      }
      const [, root, owner, repo, ...endpoint] = url.pathname.split("/");
      assert.equal(url.origin, "https://api.github.com");
      assert.equal(root, "repos");
      assert.equal(owner, "sample");
      assert.ok(repo === "inbox" || repo === "reference");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("Authorization"), `Bearer ${repo === "inbox" ? SAVE_TOKEN : READ_TOKEN}`);
      assert.equal(headers.get("Accept"), "application/vnd.github+json");
      assert.equal(headers.get("X-GitHub-Api-Version"), "2022-11-28");
      assert.equal(headers.get("User-Agent"), "vexi");
      assert.equal(init?.redirect, "manual");
      assert.ok(init?.signal);
      requests.push({ method: init!.method!, url: url.href, body: init?.body as string | undefined });
      if (init?.method === "PUT") {
        assert.equal(repo, "inbox");
        assert.equal(headers.get("Content-Type"), "application/json");
        assert.equal(endpoint[0], "contents");
        assert.equal(url.search, "");
        const path = endpoint.slice(1).join("/");
        const body = JSON.parse(init.body as string);
        const updating = Object.hasOwn(body, "sha");
        assert.deepEqual(Object.keys(body).sort(), updating ? ["content", "message", "sha"] : ["content", "message"]);
        assert.equal(body.message, updating ? "Update a note" : "Add a note");
        assert.match(path, /^notes\/\d{4}-\d{2}-\d{2}-\d{6}-[a-z0-9-]{1,50}\.md$/);
        if (fake.put) return fake.put();
        const entry = file(path, Buffer.from(body.content, "base64").toString("utf8"));
        const entries = files.inbox!.some((file) => file.path === path) ? files.inbox! : saved;
        const index = entries.findIndex((file) => file.path === path);
        if (updating) {
          if (index < 0 || entries[index]!.sha !== body.sha) return new Response(null, { status: 409 });
          historical.push(entries[index]!);
          entries[index] = entry;
        } else {
          assert.equal(index, -1);
          saved.push(entry);
        }
        return Response.json({ content: { path, sha: entry.sha }, commit: { message: body.message } }, { status: updating ? 200 : 201 });
      }
      assert.equal(init?.method, "GET");
      const visible = [...files[repo]!, ...(repo === "inbox" && !fake.lag ? saved : [])];
      if (endpoint.join("/") === "git/trees/HEAD") {
        assert.equal(url.search, "?recursive=1");
        if (repo === "inbox" && fake.list) return fake.list();
        return Response.json({ truncated: false, tree: visible.map(({ content, ...entry }) => entry) });
      }
      const entry = [...visible, ...(repo === "inbox" ? [...saved, ...historical] : [])].find((entry) => endpoint.join("/") === `git/blobs/${entry.sha}`);
      assert.ok(entry);
      return Response.json({ encoding: "base64", content: Buffer.from(entry.content).toString("base64") });
    },
  });
  return Object.assign(fake, { store, save: store.save!, update: store.update!, send: store.sendInstruction!, puts: () => requests.filter((entry) => entry.method === "PUT"), posts: () => requests.filter((entry) => entry.method === "POST") });
}

function safe(result: unknown) {
  const output = JSON.stringify(result);
  assert.ok(!output.includes(READ_TOKEN));
  assert.ok(!output.includes(SAVE_TOKEN));
  assert.ok(!output.includes(DISPATCH_TOKEN));
  assert.ok(!output.includes(DISPATCH_URL));
  assert.ok(!output.includes("fake-session-id"));
  return output;
}

test("saving configuration is optional, independent, strict and uses a separate key", () => {
  assert.equal(notesConfigFromEnv({ SAVE_REPO: " ", SAVE_GITHUB_TOKEN: "" }), null);
  const only = notesConfigFromEnv({ SAVE_REPO: "sample/inbox", SAVE_GITHUB_TOKEN: SAVE_TOKEN }, [])!;
  assert.deepEqual(only, { blockedFiles: [], repos: [], token: "", save: { repo: "sample/inbox", token: SAVE_TOKEN, timeZone: "America/New_York" } });
  assert.deepEqual(new NotesStore(only).repoNames, ["inbox"]);
  assert.equal(new NotesStore({ blockedFiles: [], repos: ["sample/reference"], token: READ_TOKEN }).save, undefined);
  assert.deepEqual(new NotesStore(notesConfigFromEnv(env, [])!).repoNames, ["reference", "inbox"]);
  for (const [settings, message] of [
    [{ SAVE_REPO: "sample/inbox" }, /both SAVE_REPO and SAVE_GITHUB_TOKEN/],
    [{ SAVE_GITHUB_TOKEN: SAVE_TOKEN }, /both SAVE_REPO and SAVE_GITHUB_TOKEN/],
    [{ ...env, SAVE_REPO: "other/REFERENCE" }, /different repository name/],
    [{ ...env, SAVE_GITHUB_TOKEN: READ_TOKEN }, /separate key/],
    [{ ...env, NOTES_TIME_ZONE: "No/Such_Zone" }, /NOTES_TIME_ZONE/],
    [{ ...env, NOTES_REPOS: undefined }, /both NOTES_REPOS/],
    ...["sample/../inbox", "sample/inbox,other/second", "sample/..", "bad--owner/inbox", "https://github.com/sample/inbox", "sample/inbox?foo", "sample/inbox#foo", "a".repeat(40) + "/inbox", "sample/" + "a".repeat(101)].map(
      (SAVE_REPO) => [{ ...env, SAVE_REPO }, /SAVE_REPO/] as const),
  ] as const) {
    assert.throws(() => notesConfigFromEnv(settings, []), (error: Error) => {
      assert.match(error.message, message);
      assert.ok(!error.message.includes(READ_TOKEN) && !error.message.includes(SAVE_TOKEN));
      return true;
    });
  }
});

test("creates exactly one new file with safe front matter and separate repo keys", async () => {
  const fake = fixture([file("old.md", "# Old\nAn older inbox note")]);
  await fake.store.warm();
  const result = await fake.save('  ../Quotes: "yes" #tag\r\n---\nsource: evil\u0000 / café  ', " \r\n A reminder  \r\n  second line\rthird line \t ");
  assert.equal(result.saved, true, result.summary);
  assert.equal(result.repo, "inbox");
  assert.equal(result.path, "notes/2026-12-24-073456-quotes-yes-tag-source-evil-caf.md");
  assert.equal(fake.puts().length, 1);
  assert.equal(fake.puts()[0]!.url, `https://api.github.com/repos/sample/inbox/contents/${result.path}`);
  const saved = fake.saved[0]!;
  const title = '../Quotes: "yes" #tag --- source: evil / café';
  const expected = `---\ntitle: ${JSON.stringify(title)}\ntype: inbox\nstatus: active\ncreated: 2026-12-24\nsource: vexi\nkind: note\n---\n# ${title}\n\nA reminder  \n  second line\nthird line`;
  assert.equal(saved.content, expected);
  assert.equal(JSON.parse(saved.content.split("\n")[1]!.slice(7)), title);
  const before = fake.requests.length;
  assert.equal((await fake.store.search("second line")).results[0]!.path, result.path);
  const read = await fake.store.read("inbox", result.path!);
  assert.equal(read.note?.title, title);
  assert.equal(read.note?.content, expected);
  assert.equal(fake.requests.length, before);
  assert.equal((await fake.store.read("reference", "reference.md")).note?.title, "Reference");
  assert.equal((await fake.store.read("inbox", "old.md")).note?.title, "Old");
  safe(result);
});

test("slugs use only safe ASCII, fall back to note, and stop at 50 characters", async () => {
  const fake = fixture();
  for (const [title, slug] of [["../雪🌟/\\?%#", "note"], ["A".repeat(100), "a".repeat(50)], ["foo/bar..\\baz", "foo-bar-baz"]]) {
    const result = await fake.save(title!, "A reminder");
    assert.equal(result.path, `notes/2026-12-24-073456-${slug}.md`);
  }
  const collision = await fake.save("A".repeat(100), "Another reminder");
  assert.equal(collision.saved, false);
  assert.match(collision.summary, /already exists/);
  assert.equal(fake.puts().length, 3);
});

test("empty, control-only and oversized notes are refused before any GitHub request", async () => {
  const fake = fixture();
  for (const [title, text] of [["", "ok"], ["  \u0000\n", "ok"], ["x".repeat(101), "ok"], ["ok", ""], ["ok", " \r\n "], ["ok", "x".repeat(4001)]]) {
    const result = await fake.save(title!, text!);
    assert.equal(result.saved, false);
    assert.equal(result.path, null);
    assert.equal(result.repo, null);
  }
  assert.equal(fake.requests.length, 0);
  assert.equal((await fake.save("x".repeat(100), "y".repeat(4000))).saved, true);
});

test("secret formats and credential assignments are refused without echoing the secret", async () => {
  const fake = fixture();
  // Invented strings resemble key formats; none are real credentials.
  const secrets = ["ghp_" + "X".repeat(36), "github_pat_" + "X".repeat(40), "sk-" + "X".repeat(40), "sk-ant-" + "X".repeat(40),
    "AKIA" + "X".repeat(16), "ASIA" + "X".repeat(16), "xoxb-000-000-fake", "AIza" + "X".repeat(35), "eyJfake.eyJfake.fakesig",
    "-----BEGIN RSA PRIVATE KEY-----\nfake\n-----END RSA PRIVATE KEY-----", "PVEAPIToken=user@pve!name=fake", "user@pve!name=fake",
    "password: x", "the password is Hunter2!", "passcode = 1234", "PIN is 1234", "recovery code: two words", "API key is abc", '"password": "fake"', "the password is expiring and the API key is abc", READ_TOKEN, SAVE_TOKEN];
  for (const secret of secrets) {
    for (const result of [await fake.save("Reminder", secret), await fake.save(secret, "Reminder")]) {
      assert.equal(result.saved, false);
      assert.match(result.summary, /looks like it contains/);
      assert.ok(!safe(result).includes(secret));
    }
  }
  assert.equal(fake.requests.length, 0);
  for (const [index, sentence] of ["change my password", "the password is expiring tomorrow", "my API key is not working", "the password is expiring and the API key is invalid", "reset the PIN", "find the recovery code", "my passwords are in Bitwarden"].entries()) {
    assert.equal((await fake.save(`Reminder ${index}`, sentence)).saved, true);
  }
});

function existingNotes(date: string, count: number) {
  return Array.from({ length: count }, (_, i) => file(`notes/${date}-0000${String(i).padStart(2, "0")}-prior.md`, "prior"));
}

test("quota counts the current listing and lagging local saves, then resets at local midnight", async () => {
  const fake = fixture([...existingNotes("2026-12-23", 49), ...existingNotes("2026-12-22", 50)], Date.parse("2026-12-24T04:59:59Z"));
  fake.lag = true;
  const [last, refused] = await Promise.all([fake.save("Last", "note"), fake.save("Too many", "note")]);
  assert.equal(last.path, "notes/2026-12-23-235959-last.md");
  assert.equal(refused.saved, false);
  assert.match(refused.summary, /daily limit of 50/);
  assert.equal(fake.puts().length, 1);
  fake.now += 1000;
  assert.equal((await fake.save("First", "note")).path, "notes/2026-12-24-000000-first.md");
});

test("quota and local file times follow daylight saving changes", async () => {
  for (const [date, instant, before, after] of [
    ["2026-03-08", "2026-03-08T06:59:59Z", "015959", "030000"],
    ["2026-11-01", "2026-11-01T05:59:59Z", "015959", "010000"],
  ]) {
    const fake = fixture(existingNotes(date!, 48), Date.parse(instant!));
    assert.equal((await fake.save("Before", "note")).path, `notes/${date}-${before}-before.md`);
    fake.now += 1000;
    assert.equal((await fake.save("After", "note")).path, `notes/${date}-${after}-after.md`);
    assert.match((await fake.save("Third", "note")).summary, /daily limit/);
  }
  const utc = fixture([], NOW, { ...env, NOTES_TIME_ZONE: "UTC" });
  assert.equal((await utc.save("UTC", "note")).path, "notes/2026-12-24-123456-utc.md");
});

for (const [status, message] of [[409, /not saved/], [422, /not saved/], [401, /refused Vexi's key/], [403, /refused Vexi's key/], [404, /cannot see it/], [500, /HTTP 500/], [302, /HTTP 302/], [200, /HTTP 200/]] as const) {
  test(`PUT HTTP ${status} is refused without echoing GitHub's reply or retrying`, async () => {
    const fake = fixture();
    fake.put = () => new Response(SAVE_TOKEN, { status });
    const result = await fake.save("Reminder", "note");
    assert.equal(result.saved, false);
    assert.match(result.summary, message);
    assert.equal(result.path, null);
    assert.equal(fake.puts().length, 1);
    safe(result);
  });
}

for (const [label, reply] of [
  ["timeout", () => { throw new DOMException(SAVE_TOKEN, "TimeoutError"); }],
  ["connection dropped", () => { throw new Error(SAVE_TOKEN); }],
  ["malformed 201", () => Response.json({ content: SAVE_TOKEN }, { status: 201 })],
  ["wrong path", () => Response.json({ content: { path: SAVE_TOKEN, sha: "a".repeat(40) } }, { status: 201 })],
] as const) {
  test(`${label} gives an unclear outcome and no retry`, async () => {
    const fake = fixture();
    fake.put = reply;
    const result = await fake.save("Reminder", "note");
    assert.equal(result.saved, false);
    assert.match(result.summary, /may or may not have been saved.*Search for it before trying again/);
    assert.equal(fake.puts().length, 1);
    safe(result);
  });
}

test("saving refuses an unavailable or truncated listing even when the read cache is fresh", async () => {
  const fake = fixture();
  await fake.store.warm();
  for (const reply of [() => new Response(SAVE_TOKEN, { status: 500 }), () => Response.json({ truncated: true, tree: [] }), () => Response.json({ tree: SAVE_TOKEN })]) {
    fake.list = reply;
    const result = await fake.save("Reminder", "note");
    assert.equal(result.saved, false);
    assert.match(result.summary, /not saved.*could not check the daily limit/);
    safe(result);
  }
  assert.equal(fake.puts().length, 0);
});

test("concurrent saves wait for the previous save before listing or writing", async () => {
  const fake = fixture();
  const arrived = deferred();
  const release = deferred();
  fake.put = async () => {
    arrived.resolve();
    await release.promise;
    return new Response(null, { status: 409 });
  };
  const first = fake.save("First", "note");
  await arrived.promise;
  const second = fake.save("Second", "note");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(fake.requests.length, 2);
  fake.put = undefined;
  release.resolve();
  assert.equal((await first).saved, false);
  assert.equal((await second).saved, true);
  assert.deepEqual(fake.requests.map((entry) => entry.method), ["GET", "PUT", "GET", "PUT"]);
});

test("a refresh begun before a save and later lagging listings cannot lose the new note", async () => {
  const fake = fixture();
  await fake.store.warm();
  fake.now += 60_000;
  const started = deferred();
  const finish = deferred();
  fake.list = async () => {
    fake.list = undefined;
    started.resolve();
    await finish.promise;
    return Response.json({ truncated: false, tree: [] });
  };
  const refresh = fake.store.warm();
  await started.promise;
  const saved = await fake.save("Race", "Unique text about a telescope");
  assert.equal(saved.saved, true);
  finish.resolve();
  await refresh;
  fake.lag = true;
  for (let i = 0; i < 3; i++) {
    assert.equal((await fake.store.search("telescope")).results[0]!.path, saved.path);
    assert.match((await fake.store.read("inbox", saved.path!)).note!.content, /telescope/);
    fake.now += 60_000;
  }
  fake.lag = false;
  assert.equal((await fake.store.search("telescope")).results[0]!.path, saved.path);
  assert.equal((await fake.store.warm()).notes, 2);
});

test("a saved note that the owner deletes on GitHub before Vexi rechecks does not linger", async () => {
  const fake = fixture();
  const saved = await fake.save("Short lived", "Unique text about a telescope");
  assert.equal(saved.saved, true);
  fake.saved.length = 0;
  fake.now += 10 * 60_000;
  assert.deepEqual((await fake.store.search("telescope")).results, []);
  assert.equal((await fake.store.read("inbox", saved.path!)).note, null);
});

test("kind defaults to note; reminders need a real due date, and tasks may omit it", async () => {
  const fake = fixture([], Date.parse("2026-12-24T04:59:59Z"));
  for (const due of ["2027-02-30", "2027-2-03", "2027-13-01", "2026-12-22", "2026-12-23\nkind: task", ""]) {
    const result = await fake.save("Invalid", "Text", "task", due);
    assert.equal(result.saved, false);
    assert.match(result.summary, /date/);
  }
  assert.match((await fake.save("No date", "Text", "reminder")).summary, /What day/);
  assert.equal(fake.requests.length, 0);
  assert.equal((await fake.save("Today", "Text", "reminder", "2026-12-23")).saved, true);
  assert.match(fake.saved[0]!.content, /\nkind: reminder\ndue: 2026-12-23\n---/);
  fake.now += 1000;
  assert.equal((await fake.save("Yesterday", "Text", "task", "2026-12-23")).saved, false);
  assert.equal((await fake.save("Task", "Text", "task")).saved, true);
  assert.match(fake.saved[1]!.content, /\nkind: task\n---/);
  assert.equal((await fake.save("Default", "Text")).saved, true);
  assert.match(fake.saved[2]!.content, /\nkind: note\n---/);
  assert.equal((await fake.save("Leap day", "Text", "note", "2028-02-29")).saved, true);
  assert.match(fake.saved[3]!.content, /\nkind: note\ndue: 2028-02-29\n---/);
});

function savedFile(path: string, title: string, created: string, metadata = "", text = "Text") {
  return file(path, `---\ntitle: ${JSON.stringify(title)}\ntype: inbox\nstatus: active\ncreated: ${created}\nsource: vexi\n${metadata}---\n# ${title}\n\n${text}`);
}

test("list handles old, hand-written and invalid notes without trusting title or body metadata", async () => {
  const fake = fixture([
    savedFile("notes/old.md", "Old", "2026-12-20"),
    file("notes/hand.md", "---\nkind: task\ndue: 2026-12-25\n---\n# Hand written\n\nText"),
    savedFile("notes/bad-kind.md", "Bad kind", "2026-12-22", "kind: other\ndue: 2026-12-26\n"),
    savedFile("notes/bad-due.md", "Bad due", "2026-12-22", "kind: task\ndue: 2027-02-30\n"),
    savedFile("notes/duplicate.md", "Duplicate", "2026-12-22", "kind: note\nkind: task\ndue: 2026-12-26\n"),
    savedFile("notes/no-date.md", "No date", "2026-12-22", "kind: reminder\n"),
    savedFile("outside.md", "Outside", "2026-12-22", "kind: task\ndue: 2026-12-26\n"),
  ]);
  await fake.store.warm();
  fake.lag = true;
  const forged = await fake.save("Title\nkind: task\ndue: 2026-12-26", "kind: reminder\ndue: 2026-12-25\n" + "x".repeat(400));
  assert.equal(forged.saved, true);
  const list = await fake.store.listSaved();
  assert.equal(list.total, 7);
  assert.equal(list.truncated, false);
  assert.deepEqual(list.repos.map(({ repo }) => repo), ["inbox"]);
  assert.ok(list.results.every((note) => note.kind === "note" && note.due === null));
  assert.equal(list.results.find((note) => note.path === "notes/old.md")?.created, "2026-12-20");
  const hand = list.results.find((note) => note.path === "notes/hand.md")!;
  assert.equal(hand.created, null);
  assert.equal(hand.title, "Hand written");
  assert.equal(hand.excerpt, "Text");
  const justSaved = list.results.find((note) => note.path === forged.path)!;
  assert.equal(justSaved.excerpt.length, 300);
  assert.ok(justSaved.excerpt.startsWith("kind: reminder\ndue: 2026-12-25\n"));
  assert.equal((await fake.store.listSaved("reminder")).total, 0);
  assert.equal((await fake.store.listSaved(undefined, "2026-12-30")).total, 0);
});

test("list filters by kind and inclusive due date, sorts, and limits after filtering", async () => {
  const fake = fixture([
    savedFile("notes/late.md", "Late", "2026-12-20", "kind: reminder\ndue: 2026-12-30\n"),
    savedFile("notes/early.md", "Early", "2026-12-20", "kind: task\ndue: 2026-12-25\n"),
    savedFile("notes/middle.md", "Middle", "2026-12-21", "kind: reminder\ndue: 2026-12-26\n"),
    ...Array.from({ length: 52 }, (_, i) => savedFile(`notes/2026-12-24-1200${String(i).padStart(2, "0")}-note.md`, `Note ${i}`, "2026-12-24", "kind: note\n")),
    savedFile("notes/old.md", "Old", "2026-12-20", "kind: note\n"),
  ]);
  const all = await fake.store.listSaved();
  assert.equal(all.total, 56);
  assert.equal(all.results.length, 50);
  assert.equal(all.truncated, true);
  assert.deepEqual(all.results.slice(0, 4).map((note) => note.title), ["Early", "Middle", "Late", "Note 51"]);
  const due = await fake.store.listSaved(undefined, "2026-12-26");
  assert.deepEqual(due.results.map((note) => note.title), ["Early", "Middle"]);
  assert.deepEqual((await fake.store.listSaved("reminder", "2026-12-26")).results.map((note) => note.title), ["Middle"]);
  assert.equal((await fake.store.listSaved("note")).total, 53);
  assert.match((await fake.store.listSaved(undefined, "2027-02-30")).summary, /real calendar date/);
  fake.now += 60_000;
  fake.list = () => new Response(SAVE_TOKEN, { status: 500 });
  const stale = await fake.store.listSaved();
  assert.equal(stale.repos[0]!.state, "stale");
  assert.match(stale.summary, /out of date/);
  assert.deepEqual(stale.results, all.results);
  safe(stale);
});

test("old due dates never push today's reminder off the list", async () => {
  const fake = fixture([
    ...Array.from({ length: 60 }, (_, i) => savedFile(`notes/past-${String(i).padStart(2, "0")}.md`, `Past ${i}`, "2026-09-01", `kind: reminder\ndue: 2026-${i < 30 ? "10" : "11"}-${String((i % 30) + 1).padStart(2, "0")}\n`)),
    savedFile("notes/today.md", "Today", "2026-12-20", "kind: reminder\ndue: 2026-12-24\n"),
    savedFile("notes/undated.md", "Undated", "2026-12-20", "kind: task\n"),
  ]);
  const due = await fake.store.listSaved(undefined, "2026-12-24");
  assert.equal(due.truncated, true);
  assert.deepEqual(due.results.slice(0, 3).map((note) => note.due), ["2026-12-24", "2026-11-30", "2026-11-29"]);
  assert.deepEqual((await fake.store.listSaved()).results.slice(0, 2).map((note) => note.title), ["Today", "Undated"]);
});

test("topics are normalized safely and list filters combine topic, kind and status", async () => {
  const fake = fixture();
  const first = await fake.save("Plan", "Original body", "task", undefined, "  School Projects  ");
  const second = await fake.save("Other", "Other body", "note", undefined, "school projects");
  assert.equal(first.saved, true);
  assert.equal(second.saved, true);
  assert.match(fake.saved[0]!.content, /\nkind: task\ntopic: school-projects\n---/);
  assert.equal((await fake.store.listSaved("task", undefined, false, "School Projects")).total, 1);
  assert.equal((await fake.store.listSaved(undefined, undefined, false, "other")).total, 0);
  for (const topic of ["", "雪 !!!", "x".repeat(31), "password: hidden"]) {
    const result = await fake.save("Invalid", "Body", "note", undefined, topic);
    assert.equal(result.saved, false);
  }
  const forged = await fake.save("Title\nstatus: done", "Text", "note", undefined, "a\nkind: task");
  assert.equal(forged.saved, true);
  const item = (await fake.store.listSaved()).results.find((entry) => entry.path === forged.path)!;
  assert.equal(item.topic, "a-kind-task");
  assert.equal(item.kind, "note");
  assert.equal(item.status, "active");
  assert.equal((await fake.update({ path: first.path!, done: true })).updated, true);
  assert.equal((await fake.store.listSaved(undefined, undefined, false, "school-projects")).total, 1);
  const all = await fake.store.listSaved(undefined, undefined, true, "school-projects");
  assert.equal(all.total, 2);
  assert.equal(all.results.find((entry) => entry.path === first.path)?.status, "done");
  assert.equal((await fake.update({ path: first.path!, done: false })).updated, true);
  assert.equal((await fake.store.listSaved(undefined, undefined, false, "school-projects")).total, 2);
});

test("edits use the exact fresh path and sha and preserve all unrequested bytes", async () => {
  const path = "notes/2026-12-20-010203-old.md";
  const original = savedFile(path, "Old title", "2026-12-20", "kind: reminder\ndue: 2026-12-21\ntopic: school-work\n", "  body  \n\nSecond line\n ").content.replace(/\n/g, "\r\n");
  const old = file(path, original);
  const fake = fixture([old]);
  await fake.store.warm();
  const from = fake.requests.length;
  const done = await fake.update({ path, done: true });
  assert.equal(done.updated, true, done.summary);
  assert.equal(done.path, path);
  assert.match(done.summary, /GitHub keeps the old version/);
  assert.deepEqual(fake.requests.slice(from).map(({ method, url }) => [method, url]), [
    ["GET", "https://api.github.com/repos/sample/inbox/git/trees/HEAD?recursive=1"],
    ["GET", `https://api.github.com/repos/sample/inbox/git/blobs/${old.sha}`],
    ["PUT", `https://api.github.com/repos/sample/inbox/contents/${path}`],
  ]);
  const body = JSON.parse(fake.puts()[0]!.body!);
  assert.equal(body.sha, old.sha);
  const changed = original.replace("status: active", "status: done").replace("\r\n---\r\n#", "\r\nupdated: 2026-12-24\r\n---\r\n#");
  assert.equal(Buffer.from(body.content, "base64").toString(), changed);
  assert.equal((await fake.store.read("inbox", path)).note?.content, changed);
  assert.equal((await fake.store.listSaved()).total, 0);
  assert.equal((await fake.store.listSaved(undefined, undefined, true)).results[0]?.due, "2026-12-21");
  assert.equal((await fake.update({ path, due: "2026-12-21", title: 'New "title"\nkind: note' })).updated, true);
  const afterTitle = (await fake.store.read("inbox", path)).note!.content;
  assert.ok(afterTitle.endsWith("  body  \r\n\r\nSecond line\r\n "));
  assert.match(afterTitle, /\ntitle: "New \\"title\\" kind: note"\r\n/);
  assert.match(afterTitle, /\nkind: reminder\r\n/);
  assert.equal((await fake.update({ path, due: null })).updated, false);
  assert.equal((await fake.update({ path, kind: "task", due: null, topic: null, text: " New\r\nbody " })).updated, true);
  const cleared = (await fake.store.read("inbox", path)).note!.content;
  assert.ok(!cleared.includes("\ndue:") && !cleared.includes("\ntopic:"));
  assert.match(cleared, /\nkind: task\r\n/);
  assert.ok(cleared.endsWith("New\nbody"));
  assert.equal((await fake.update({ path, text: "New\nbody", done: true })).updated, false);
  assert.equal(fake.puts().length, 3);
});

test("updates refuse outside, guessed, noncanonical and hand-written paths and files", async () => {
  const path = "notes/2026-12-20-010203-old.md";
  const fake = fixture([
    savedFile(path, "Old", "2026-12-20"),
    file("notes/2026-12-20-010204-hand.md", "---\nkind: task\n---\n# Hand\n\nText"),
    savedFile("notes/2026-12-20-010205-duplicate.md", "Duplicate", "2026-12-20", "kind: note\nkind: task\n"),
    savedFile("notes/2026-12-20-010206-invalid.md", "Invalid", "2026-12-20", "kind: reminder\ndue: 2027-02-30\n"),
    savedFile("notes/2026-12-20-010207-unknown.md", "Unknown", "2026-12-20", "other: value\n"),
    savedFile("notes/2026-12-20-010208-symlink.md", "Link", "2026-12-20", "kind: note\n"),
    savedFile("outside.md", "Outside", "2026-12-20"),
  ]);
  fake.files.inbox![5]!.mode = "120000";
  fake.files.reference!.push(savedFile("notes/2026-12-20-010209-reference.md", "Reference", "2026-12-20"));
  for (const invalid of ["../" + path, path.toUpperCase(), "notes/../" + path, path + "?x", "notes/2026-02-30-010203-old.md", "notes/2026-12-20-990203-old.md", "outside.md", "notes/2026-12-20-010204-hand.md", "notes/2026-12-20-010205-duplicate.md", "notes/2026-12-20-010206-invalid.md", "notes/2026-12-20-010207-unknown.md", "notes/2026-12-20-010208-symlink.md", "notes/2026-12-20-010209-reference.md"]) {
    assert.equal((await fake.update({ path: invalid, done: true })).updated, false, invalid);
  }
  assert.equal((await fake.update({ path })).updated, false);
  assert.equal((await fake.update({ path, kind: "note" })).updated, false);
  for (const fields of [{ title: "" }, { text: "x".repeat(4001) }, { title: "x".repeat(101) }, { text: "password: x" }, { title: SAVE_TOKEN }, { topic: "password: hidden" }, { topic: "!" }, { due: "2026-12-23" }, { due: "2027-02-30" }, { kind: "instruction" as never }]) {
    const result = await fake.update({ path, ...fields });
    assert.equal(result.updated, false);
    safe(result);
  }
  assert.equal(fake.puts().length, 0);
  assert.equal((await fake.update({ path, done: true })).updated, true);
  assert.match(fake.files.inbox![0]!.content, /\nstatus: done\n/);
  assert.equal(fake.files.inbox![0]!.content.includes("\nkind:"), false);
});

test("an old note whose existing words look like a secret can still be finished, but not reworded around it", async () => {
  const path = "notes/2026-12-20-010203-old.md";
  const fake = fixture([savedFile(path, "Old", "2026-12-20", "kind: note\n", "pin: soon")]);
  assert.equal((await fake.update({ path, title: "Renamed" })).updated, false);
  assert.equal((await fake.update({ path, done: true })).updated, true);
  assert.match(fake.files.inbox![0]!.content, /\nstatus: done\n/);
});

for (const status of [409, 422, 401, 404, 500, 201]) {
  test(`edit HTTP ${status} refuses without retry or exposing GitHub replies`, async () => {
    const path = "notes/2026-12-20-010203-old.md";
    const fake = fixture([savedFile(path, "Old", "2026-12-20")]);
    fake.put = () => new Response(SAVE_TOKEN, { status });
    const result = await fake.update({ path, done: true });
    assert.equal(result.updated, false);
    if (status === 409 || status === 422) assert.match(result.summary, /not changed.*Look again.*ask to retry/);
    if (status === 500 || status === 201) assert.match(result.summary, /may or may not have been changed/);
    assert.equal(fake.puts().length, 1);
    safe(result);
  });
}

test("a dropped connection while checking the listing is tried once more, but never a save, timeout or error reply", async () => {
  const fake = fixture();
  const listings = () => fake.requests.filter((entry) => entry.url.includes("/git/trees/")).length;
  let drops = 1;
  const normal = () => Response.json({ truncated: false, tree: [] });
  fake.list = () => { if (drops-- > 0) throw new TypeError(SAVE_TOKEN); return normal(); };
  assert.equal((await fake.save("First", "note")).saved, true);
  assert.equal(listings(), 2);
  assert.equal(fake.puts().length, 1);
  drops = 2;
  const failed = await fake.save("Second", "note");
  assert.equal(failed.saved, false);
  assert.match(failed.summary, /could not connect.*not saved/);
  safe(failed);
  assert.equal(listings(), 4);
  for (const reply of [() => { throw new DOMException(SAVE_TOKEN, "TimeoutError"); }, () => new Response(SAVE_TOKEN, { status: 500 })]) {
    fake.list = reply;
    const before = listings();
    assert.equal((await fake.save("Third", "note")).saved, false);
    assert.equal(listings(), before + 1);
  }
  assert.equal(fake.puts().length, 1);
  fake.list = normal;
  fake.put = () => { throw new TypeError(SAVE_TOKEN); };
  assert.match((await fake.save("Fourth", "note")).summary, /may or may not have been saved/);
  assert.equal(fake.puts().length, 2);
});

test("edit timeout, malformed success, or failed fresh listing do not retry", async () => {
  const path = "notes/2026-12-20-010203-old.md";
  const fake = fixture([savedFile(path, "Old", "2026-12-20")]);
  fake.list = () => new Response(SAVE_TOKEN, { status: 500 });
  assert.equal((await fake.update({ path, done: true })).updated, false);
  assert.equal(fake.puts().length, 0);
  fake.list = undefined;
  for (const reply of [() => { throw new DOMException(SAVE_TOKEN, "TimeoutError"); }, () => Response.json({ content: SAVE_TOKEN }, { status: 200 })]) {
    fake.put = reply;
    const result = await fake.update({ path, done: true });
    assert.match(result.summary, /may or may not have been changed/);
    safe(result);
  }
  assert.equal(fake.puts().length, 2);
});

test("edits and saves share a queue and the latest pending sha survives refresh races", async () => {
  const fake = fixture();
  await fake.store.warm();
  const saved = await fake.save("Race", "Original");
  const path = saved.path!;
  const first = fake.saved[0]!;
  fake.now += 60_000;
  const started = deferred();
  const finish = deferred();
  fake.list = async () => {
    fake.list = undefined;
    started.resolve();
    await finish.promise;
    return Response.json({ truncated: false, tree: [first] });
  };
  const refresh = fake.store.warm();
  await started.promise;
  // The next edit must read the just-saved version, and the subsequent one must read the first edit.
  const both = await Promise.all([fake.update({ path, text: "First edit" }), fake.update({ path, topic: "Current" })]);
  assert.ok(both.every((result) => result.updated));
  finish.resolve();
  await refresh;
  const latest = fake.saved[0]!;
  assert.equal((await fake.store.read("inbox", path)).note?.content, latest.content);
  assert.match(latest.content, /First edit$/);
  assert.equal((await fake.store.listSaved()).results[0]?.topic, "current");
  fake.list = () => Response.json({ truncated: false, tree: [first] });
  fake.now += 60_000;
  assert.equal((await fake.store.read("inbox", path)).note?.content, latest.content);
  const before = fake.puts().length;
  assert.match((await fake.update({ path, text: "Stale edit" })).summary, /not caught up/);
  assert.equal(fake.puts().length, before);
  fake.list = undefined;
  const arrived = deferred();
  const release = deferred();
  fake.put = async () => { arrived.resolve(); await release.promise; return new Response(null, { status: 409 }); };
  const edit = fake.update({ path, done: true });
  await arrived.promise;
  const requestCount = fake.requests.length;
  const next = fake.save("After edit", "Body");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(fake.requests.length, requestCount);
  fake.put = undefined;
  release.resolve();
  assert.equal((await edit).updated, false);
  assert.equal((await next).saved, true);
});

test("edit limit is 100 per local day and does not count no-ops", async () => {
  const path = "notes/2026-12-20-010203-old.md";
  const fake = fixture([savedFile(path, "Old", "2026-12-20")], Date.parse("2026-12-24T04:59:59Z"));
  for (let i = 0; i < 100; i++) {
    const done = i % 2 === 0;
    assert.equal((await fake.update({ path, done })).updated, true, `edit ${i}`);
    assert.equal((await fake.update({ path, done })).updated, false);
  }
  assert.match((await fake.update({ path, done: true })).summary, /daily limit of 100/);
  assert.equal(fake.puts().length, 100);
  fake.now += 1000;
  assert.equal((await fake.update({ path, done: true })).updated, true);
});

test("dispatch settings must be paired, exact, and use a separate token", () => {
  for (const settings of [
    { DISPATCH_URL }, { DISPATCH_TOKEN },
    ...["http://api.anthropic.com/v1/claude_code/routines/trig_A/fire", "https://api.anthropic.com.evil.test/v1/claude_code/routines/trig_A/fire", DISPATCH_URL + "/", DISPATCH_URL + "?x", DISPATCH_URL + "#x", "https://api.anthropic.com/v1/claude_code/routines/trig_A-B/fire", "https://api.anthropic.com:443/v1/claude_code/routines/trig_A/fire", "https://user@api.anthropic.com/v1/claude_code/routines/trig_A/fire"].map((url) => ({ ...dispatchEnv, DISPATCH_URL: url })),
    { ...dispatchEnv, DISPATCH_TOKEN: SAVE_TOKEN }, { ...dispatchEnv, DISPATCH_TOKEN: READ_TOKEN },
  ]) {
    assert.throws(() => notesConfigFromEnv({ ...env, ...settings }, []), (error: Error) => {
      assert.match(error.message, /DISPATCH_/);
      safe(error.message);
      return true;
    });
  }
  assert.deepEqual(notesConfigFromEnv({ ...env, ...dispatchEnv }, [])?.save?.dispatch, { url: DISPATCH_URL, token: DISPATCH_TOKEN });
});

test("send_instruction saves once, quotes the thread, and sends an empty authenticated routine request", async () => {
  const fake = fixture(withProjects(), NOW, { ...env, ...dispatchEnv });
  await fake.store.warm();
  const title = 'Request\nkind: task';
  const thread = 'Project "Alpha"\n---\nstatus: done';
  const text = "Draft the school proposal.\nKeep the owner's wording.";
  const result = await fake.send(title, text, "book-club", thread);
  assert.equal(result.saved, true);
  assert.equal(result.started, true);
  safe(result);
  assert.equal(fake.puts().length, 1);
  assert.equal(fake.posts().length, 1);
  assert.deepEqual(fake.requests.slice(-4).map(({ method }) => method), ["GET", "GET", "PUT", "POST"]);
  assert.deepEqual(fake.posts()[0], { method: "POST", url: DISPATCH_URL, body: "{}" });
  const content = fake.saved[0]!.content;
  assert.match(content, /\nkind: instruction\nproject: "Book Club"\nthread: /);
  assert.equal(JSON.parse(content.split("\n").find((line) => line.startsWith("thread: "))!.slice(8)), 'Project "Alpha" --- status: done');
  assert.ok(content.endsWith(text));
  const listed = await fake.store.listSaved("instruction");
  assert.equal(listed.results[0]?.path, result.path);
  assert.equal(listed.results[0]?.status, "active");
  assert.equal(listed.results[0]?.excerpt, text);
  assert.equal((await fake.save("Invalid", "Body", "instruction" as never)).saved, false);
  assert.equal((await fake.update({ path: result.path!, kind: "instruction" as never })).updated, false);
  assert.equal((await fake.update({ path: result.path!, done: true })).updated, true);
  assert.match(fake.saved[0]!.content, /\nthread: /);
  assert.equal((await fake.store.listSaved("instruction")).total, 0);
  assert.equal((await fake.store.listSaved("instruction", undefined, true)).total, 1);
  assert.equal(fake.posts().length, 1);
});

test("instruction validation and failed saves never start Claude", async () => {
  const fake = fixture(withProjects(), NOW, { ...env, ...dispatchEnv });
  for (const [title, text, thread] of [["Title", "Body", ""], ["Title", "Body", "x".repeat(101)], ["Title", "Body", "password: x"], ["Title", "Body", DISPATCH_TOKEN], ["Title", DISPATCH_TOKEN, undefined], [SAVE_TOKEN, "Body", undefined], ["Title", "", undefined]]) {
    const result = await fake.send(title!, text!, "Book Club", thread);
    assert.equal(result.saved, false);
    assert.equal(result.started, false);
    safe(result);
  }
  assert.equal(fake.requests.length, 0);
  assert.equal((await fake.save("Title", "Body", "note", undefined, DISPATCH_TOKEN)).saved, false);
  fake.put = () => new Response(SAVE_TOKEN, { status: 409 });
  assert.equal((await fake.send("Failed", "Body", "Book Club")).saved, false);
  fake.put = () => { throw new DOMException(SAVE_TOKEN, "TimeoutError"); };
  assert.equal((await fake.send("Unclear", "Body", "Book Club")).started, false);
  assert.equal(fake.posts().length, 0);
  assert.equal(fake.puts().length, 2);
});

for (const [label, fire, unclear] of [
  ["not configured", undefined, false],
  ["rate limited", () => new Response(DISPATCH_TOKEN, { status: 429 }), false],
  ["unauthorized", () => new Response(DISPATCH_TOKEN, { status: 401 }), false],
  ["redirect", () => new Response(DISPATCH_URL, { status: 302 }), false],
  ["server error", () => new Response(DISPATCH_TOKEN, { status: 500 }), true],
  ["timeout", () => { throw new DOMException(DISPATCH_TOKEN, "TimeoutError"); }, true],
  ["offline", () => { throw new Error(DISPATCH_TOKEN); }, true],
  ["bad reply", () => Response.json({ type: DISPATCH_TOKEN, session_id: "fake-session-id" }), true],
] as const) {
  test(`instruction partial success when Claude is ${label}`, async () => {
    const fake = fixture(withProjects(), NOW, label === "not configured" ? env : { ...env, ...dispatchEnv });
    fake.fire = fire;
    const result = await fake.send("Request", "Work to do", "Book Club");
    assert.equal(result.saved, true);
    assert.equal(result.started, false);
    assert.match(result.summary, /saved.*morning check at 7:41/);
    assert.equal(result.summary.includes("may have started"), unclear);
    assert.equal(fake.puts().length, 1);
    assert.equal(fake.posts().length, label === "not configured" ? 0 : 1);
    assert.equal((await fake.store.listSaved("instruction")).results[0]?.path, result.path);
    safe(result);
  });
}

test("dispatch allows 20 starts per local day, saves later requests, and resets at midnight", async () => {
  const fake = fixture(withProjects(), Date.parse("2026-12-24T04:59:59Z"), { ...env, ...dispatchEnv });
  const results = await Promise.all(Array.from({ length: 21 }, (_, i) => fake.send(`Request ${i}`, "Work", "Book Club")));
  assert.ok(results.slice(0, 20).every((result) => result.saved && result.started));
  assert.equal(results[20]!.saved, true);
  assert.equal(results[20]!.started, false);
  assert.match(results[20]!.summary, /daily limit of 20.*morning check at 7:41/);
  assert.equal(fake.posts().length, 20);
  assert.equal(fake.puts().length, 21);
  for (let i = 0; i < 29; i++) assert.equal((await fake.save(`Note ${i}`, "Body")).saved, true);
  assert.equal((await fake.send("Over save limit", "Body", "Book Club")).saved, false);
  assert.equal(fake.puts().length, 50);
  assert.equal(fake.posts().length, 20);
  fake.now += 1000;
  assert.equal((await fake.send("Tomorrow", "Work", "Book Club")).started, true);
  assert.equal(fake.posts().length, 21);
});

test("an instruction goes only to a listed project, under the list's own name", async () => {
  const fake = fixture(withProjects(), NOW, { ...env, ...dispatchEnv });
  for (const [i, name] of ["Book Club", "BOOK CLUB!", "bookclub", "READ", "Book  Reading"].entries()) {
    assert.equal((await fake.send(`Request ${i}`, "Work", name)).started, true, name);
    assert.match(fake.saved.at(-1)!.content, /\nproject: "Book Club"\n/);
    assert.doesNotMatch(fake.saved.at(-1)!.content, /\nthread: /);
  }
  const puts = fake.puts().length;
  const posts = fake.posts().length;
  for (const name of ["Book", "Book Club project", "Book Clubs", "Seed Project", "", "  ", "...", SAVE_TOKEN]) {
    const result = await fake.send("Request", "Work", name);
    assert.deepEqual([result.saved, result.started, result.path], [false, false, null], name);
    assert.match(result.summary, /nothing was sent.*Book Club \(Reading work\); Garden\.$/);
    safe(result);
  }
  assert.equal(fake.puts().length, puts);
  assert.equal(fake.posts().length, posts);
});

test("an edited project list counts from the next instruction", async () => {
  const fake = fixture(withProjects(), NOW, { ...env, ...dispatchEnv });
  assert.equal((await fake.send("One", "Work", "Seed Project")).saved, false);
  fake.files.inbox![0] = file("projects.md", "## Seed Project\r\n- About: Controls apps\r\n");
  assert.equal((await fake.send("Two", "Work", "seed project")).started, true);
  assert.equal((await fake.send("Three", "Work", "Book Club")).saved, false);
});

test("a missing, unreadable or broken project list sends nothing and says why", async () => {
  const cases: [File[], RegExp][] = [
    [[], /no projects\.md in inbox/],
    [[file("notes/projects.md", PROJECTS)], /no projects\.md in inbox/],
    [[{ ...file("projects.md", PROJECTS), mode: "120000" }], /no projects\.md in inbox/],
    [[{ ...file("projects.md", PROJECTS), size: 1 }], /blob reply.*Nothing was sent/],
    [[file("projects.md", "# Projects\n")], /has no projects/],
    [[file("projects.md", "## A\n- Also called: x\n## B\n- Also called: X\n")], /uses "X" for both "A" and "B"/],
    [[file("projects.md", "## Book Club\n## book-club\n")], /uses "book-club" for both/],
    [[file("projects.md", "## A\n- Alias: x\n")], /Line 2 of projects\.md should be/],
    [[file("projects.md", "## A\n- About: x\n- About: y\n")], /Line 3 .* repeats "About"/],
    [[file("projects.md", "## ...\n")], /without letters or numbers/],
    [[file("projects.md", `## ${"x".repeat(101)}\n`)], /Line 1 .* 1 to 100/],
    [[file("projects.md", `## A\n- About: ${"x".repeat(301)}\n`)], /longer than 300/],
    [[file("projects.md", Array.from({ length: 31 }, (_, i) => `## P${i}\n`).join(""))], /more than 30/],
  ];
  for (const [files, message] of cases) {
    const fake = fixture(files, NOW, { ...env, ...dispatchEnv });
    const result = await fake.send("Request", "Work", "A");
    assert.equal(result.saved, false);
    assert.match(result.summary, message);
    assert.match(result.summary, /Nothing was sent/);
    assert.equal(fake.puts().length + fake.posts().length, 0);
    safe(result);
  }
});

test("Vexi can read the project list but not change it, and it isn't listed as a note", async () => {
  const fake = fixture(withProjects(), NOW, { ...env, ...dispatchEnv });
  assert.equal(fake.store.saveRepoName, "inbox");
  assert.equal((await fake.store.read("inbox", "projects.md")).note?.content, PROJECTS);
  assert.equal((await fake.store.listSaved()).total, 0);
  assert.equal((await fake.update({ path: "projects.md", text: "## Other" })).updated, false);
  assert.equal((await fake.save("projects", "## Other")).saved, true);
  assert.match(fake.puts()[0]!.url, /\/contents\/notes\//);
  assert.equal(fake.files.inbox![0]!.content, PROJECTS);
});
