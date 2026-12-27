// Talks to Vexi the way Claude does: a real MCP client over HTTP, with fake Atlas data.
import assert from "node:assert/strict";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { NotesStore } from "../src/notes.js";
import { createVexiServer } from "../src/server.js";

const vexi = createVexiServer({
  services: { name: "Atlas", about: "sample services", list: [{ name: "Sample", url: "https://sample.test/", expectStatus: 200 }] },
  allowedHosts: ["vexi.test"],
  servicesOptions: { fetchFn: async () => new Response("ok") },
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

test("a client can find and call services_status", async () => {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ["services_status"]);
  assert.match(tools[0]!.description!, /Atlas, sample services/);
  assert.equal(tools[0]!.annotations?.readOnlyHint, true);

  const result = await client.callTool({ name: "services_status", arguments: {} });
  const status = result.structuredContent as { summary: string };
  assert.equal(status.summary, "All services answered normally (1 checked).");
  await client.close();
});

function statusFor(path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path, method: "POST", headers }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    })
      .on("error", reject)
      .end();
  });
}

test("requests from other websites are refused", async () => {
  assert.equal(await statusFor("/mcp", { Origin: "https://evil.example" }), 403);
  assert.equal(await statusFor("/mcp", { Host: "evil.example" }), 403);
});

test("other paths are not found", async () => {
  assert.equal(await statusFor("/", {}), 404);
});

test("a host on the allowed list gets through", async () => {
  assert.equal(await statusFor("/health", { Host: "vexi.test:3000" }), 200);
  assert.equal(await statusFor("/health", { Host: "evil.example" }), 403);
});

test("the home server tool appears only when configured", async (t) => {
  const withHomeServer = createVexiServer({
    homeServer: { name: "Orion", url: "https://orion.test", token: "sample" },
    homeServerOptions: { fetchFn: async () => new Response(null, { status: 401 }) },
  });
  await new Promise<void>((resolve) => withHomeServer.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    withHomeServer.closeAllConnections();
    withHomeServer.close();
  });
  const { port: homeServerPort } = withHomeServer.address() as AddressInfo;
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${homeServerPort}/mcp`)));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["home_server_status"]);
  assert.match(tools[0]!.description!, /Orion/);
  assert.doesNotMatch(tools[0]!.description!, /separate from/);
  const result = await client.callTool({ name: "home_server_status", arguments: {} });
  assert.equal((result.structuredContent as { summary: string }).summary, "Orion refused Vexi's key.");
  await client.close();
});

test("a real MCP client can search and read configured notes, sharing the store between requests", async (t) => {
  const calls: string[] = [];
  const requests: string[] = [];
  const content = "# Today\nFinish the project plan.";
  const sha = "a".repeat(40);
  const notes = new NotesStore({ blockedFiles: [], repos: ["sample/planning", "sample/workspace"], token: "sample-not-real" }, {
    fetchFn: async (input) => {
      const url = String(input);
      requests.push(url);
      if (url.includes("workspace")) return new Response(null, { status: 404 });
      if (url.endsWith("trees/HEAD?recursive=1")) {
        return Response.json({ truncated: false, tree: [{ path: "TODAY.md", type: "blob", mode: "100644", sha, size: Buffer.byteLength(content) }] });
      }
      assert.ok(url.endsWith(`/blobs/${sha}`));
      return Response.json({ encoding: "base64", content: Buffer.from(content).toString("base64") });
    },
  });
  const withNotes = createVexiServer({ notes, notesGuidance: { about: "sample plans", startWith: "TODAY.md in planning" }, onToolCall: (tool) => calls.push(tool) });
  await new Promise<void>((resolve) => withNotes.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    withNotes.closeAllConnections();
    withNotes.close();
  });
  const { port: notesPort } = withNotes.address() as AddressInfo;
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${notesPort}/mcp`)));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["read_note", "search_notes"]);
  for (const tool of tools.filter((tool) => tool.name.endsWith("note") || tool.name.endsWith("notes"))) {
    assert.equal(tool.annotations?.readOnlyHint, true);
    assert.ok(tool.outputSchema);
    assert.match(tool.description!, /planning.*workspace/);
    assert.match(tool.description!, /sample plans/);
    assert.match(tool.description!, /TODAY.md in planning/);
  }
  const search = await client.callTool({ name: "search_notes", arguments: { query: "project plan" } });
  assert.equal(search.isError, undefined);
  const found = search.structuredContent as { summary: string; results: { path: string; repo: string }[] };
  assert.equal(found.results[0]!.path, "TODAY.md");
  assert.equal(found.results[0]!.repo, "planning");
  assert.match(found.summary, /workspace.*cannot see it/);
  const read = await client.callTool({ name: "read_note", arguments: { repo: "planning", path: "today.md" } });
  assert.equal((read.structuredContent as { note: { content: string; part: number } }).note.content, content);
  const missing = await client.callTool({ name: "read_note", arguments: { repo: "planning", path: "missing.md" } });
  assert.equal(missing.isError, undefined);
  assert.match((missing.structuredContent as { summary: string }).summary, /no such note/);
  assert.deepEqual(calls, ["search_notes", "read_note", "read_note"]);
  assert.equal(requests.length, 3);
});

test("a real MCP client can save, list, search, read, update and send an instruction", async (t) => {
  const calls: string[] = [];
  let writes = 0;
  let starts = 0;
  let lag = true;
  const entries = new Map<string, { sha: string; content: string }>();
  const dispatch = { url: "https://api.anthropic.com/v1/claude_code/routines/trig_Fake123/fire", token: "fake-dispatch-key" };
  const notes = new NotesStore({ blockedFiles: [], repos: [], token: "", save: { repo: "sample/inbox", token: "fake-save-key", timeZone: "America/New_York", dispatch } }, {
    now: () => Date.parse("2026-12-24T12:00:00Z"),
    fetchFn: async (input, init) => {
      const url = String(input);
      if (url === dispatch.url) {
        assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fake-dispatch-key");
        assert.equal(init?.method, "POST");
        assert.equal(init?.body, "{}");
        starts++;
        return Response.json({ type: "routine_fire", session_id: "fake-session-id" });
      }
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fake-save-key");
      const prefix = "https://api.github.com/repos/sample/inbox/";
      assert.ok(url.startsWith(prefix));
      if (init?.method === "GET") {
        if (url === `${prefix}git/trees/HEAD?recursive=1`) {
          return Response.json({ truncated: false, tree: lag ? [] : [...entries].map(([path, entry]) => ({ path, sha: entry.sha, type: "blob", mode: "100644", size: Buffer.byteLength(entry.content) })) });
        }
        const entry = [...entries.values()].find((entry) => url === `${prefix}git/blobs/${entry.sha}`);
        assert.ok(entry);
        return Response.json({ encoding: "base64", content: Buffer.from(entry.content).toString("base64") });
      }
      assert.equal(init?.method, "PUT");
      assert.ok(url.startsWith(`${prefix}contents/notes/`));
      const path = url.slice(`${prefix}contents/`.length);
      const body = JSON.parse(init.body as string);
      const old = entries.get(path);
      assert.equal(body.sha, old?.sha);
      const sha = String(++writes).repeat(40);
      entries.set(path, { sha, content: Buffer.from(body.content, "base64").toString() });
      return Response.json({ content: { path, sha } }, { status: old ? 200 : 201 });
    },
  });
  const server = createVexiServer({ notes, notesGuidance: { about: "sample plans", startWith: "TODAY.md in planning" }, onToolCall: (tool) => calls.push(tool) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`)));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["list_saved_notes", "read_note", "save_note", "search_notes", "send_instruction", "update_note"]);
  const saveTool = tools.find((tool) => tool.name === "save_note")!;
  assert.deepEqual(saveTool.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  assert.ok(saveTool.outputSchema);
  assert.match(saveTool.description!, /only when the owner asks/);
  assert.match(saveTool.description!, /cannot edit or delete/);
  const save = await client.callTool({ name: "save_note", arguments: { title: "Telescope", text: "Remember to buy a telescope.", kind: "reminder", due: "2026-12-25", topic: "Space Project" } });
  assert.equal(save.isError, undefined);
  const result = save.structuredContent as { saved: boolean; repo: string; path: string };
  assert.equal(result.saved, true);
  assert.equal(result.repo, "inbox");
  const listTool = tools.find((tool) => tool.name === "list_saved_notes")!;
  assert.equal(listTool.annotations?.readOnlyHint, true);
  assert.ok(listTool.outputSchema);
  const list = await client.callTool({ name: "list_saved_notes", arguments: { kind: "reminder", due_by: "2026-12-25" } });
  assert.equal(list.isError, undefined);
  const listed = list.structuredContent as { total: number; results: { path: string; kind: string; due: string; excerpt: string }[] };
  assert.equal(listed.total, 1);
  assert.deepEqual(listed.results[0], { repo: "inbox", path: result.path, title: "Telescope", kind: "reminder", due: "2026-12-25", created: "2026-12-24", topic: "space-project", status: "active", excerpt: "Remember to buy a telescope." });
  const search = await client.callTool({ name: "search_notes", arguments: { query: "telescope" } });
  const found = (search.structuredContent as { results: { path: string; repo: string; title: string }[] }).results[0]!;
  assert.equal(found.path, result.path);
  assert.equal(found.repo, result.repo);
  assert.equal(found.title, "Telescope");
  const read = await client.callTool({ name: "read_note", arguments: { repo: found.repo, path: found.path } });
  assert.match((read.structuredContent as { note: { content: string } }).note.content, /# Telescope\n\nRemember to buy a telescope\./);
  lag = false;
  const updateTool = tools.find((tool) => tool.name === "update_note")!;
  assert.deepEqual(updateTool.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.ok(updateTool.outputSchema);
  const update = await client.callTool({ name: "update_note", arguments: { path: result.path, done: true, title: "New telescope" } });
  assert.equal(update.isError, undefined);
  assert.equal((update.structuredContent as { updated: boolean }).updated, true);
  const doneList = await client.callTool({ name: "list_saved_notes", arguments: { include_done: true, topic: "Space Project" } });
  const done = (doneList.structuredContent as { results: { title: string; status: string; path: string }[] }).results[0]!;
  assert.equal(done.path, result.path);
  assert.equal(done.title, "New telescope");
  assert.equal(done.status, "done");
  const sendTool = tools.find((tool) => tool.name === "send_instruction")!;
  assert.deepEqual(sendTool.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
  assert.ok(sendTool.outputSchema);
  assert.deepEqual([...(sendTool.inputSchema.required ?? [])].sort(), ["project", "text", "title"]);
  assert.match(sendTool.description!, /read projects\.md in inbox/);
  entries.set("projects.md", { sha: "f".repeat(40), content: "## Project Alpha\n" });
  const send = await client.callTool({ name: "send_instruction", arguments: { title: "Draft", text: "Draft the plan", project: "project alpha", thread: "Planning" } });
  assert.equal(send.isError, undefined);
  const sent = send.structuredContent as { saved: boolean; started: boolean; path: string };
  assert.equal(sent.saved, true);
  assert.equal(sent.started, true);
  const instructions = await client.callTool({ name: "list_saved_notes", arguments: { kind: "instruction" } });
  assert.equal((instructions.structuredContent as { results: { path: string }[] }).results[0]?.path, sent.path);
  assert.ok(!JSON.stringify(send).includes("fake-dispatch-key"));
  assert.ok(!JSON.stringify(send).includes(dispatch.url));
  assert.ok(!JSON.stringify(send).includes("fake-session-id"));
  const refusal = await client.callTool({ name: "save_note", arguments: { title: "Secret", text: "password: fake-password-value" } });
  assert.equal((refusal.structuredContent as { saved: boolean }).saved, false);
  assert.ok(!JSON.stringify(refusal).includes("fake-password-value"));
  assert.ok(!JSON.stringify([save, list, search, read, refusal]).includes("fake-save-key"));
  assert.deepEqual(calls, ["save_note", "list_saved_notes", "search_notes", "read_note", "update_note", "list_saved_notes", "send_instruction", "list_saved_notes", "save_note"]);
  assert.equal(writes, 3);
  assert.equal(starts, 1);
});

test("both tools identify their configured servers as separate", async (t) => {
  const server = createVexiServer({
    services: { name: "Atlas", about: "sample services", list: [{ name: "Website", url: "https://example.org", expectStatus: 200 }] },
    homeServer: { name: "Orion", url: "https://orion.test", token: "sample" },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`)));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["home_server_status", "services_status"]);
  assert.match(tools.find((tool) => tool.name === "home_server_status")!.description!, /Orion is separate from Atlas.*never mix up/);
  assert.match(tools.find((tool) => tool.name === "services_status")!.description!, /It cannot see processor, memory/);
});
