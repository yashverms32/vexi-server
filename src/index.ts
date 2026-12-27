import { loadConfig } from "./config.js";
import { accessConfigFromEnv, createAccessCheck } from "./access.js";
import { appKeyFromEnv } from "./app-key.js";
import { homeServerConfigFromEnv } from "./home-server.js";
import { notesConfigFromEnv, NotesStore } from "./notes.js";
import { createVexiServer, type VexiOptions } from "./server.js";

// Vexi runs in one of two modes, each in its own container on the home server:
//   private: your own Tailscale devices. No sign-in, so it must never be made public.
//   public:  Claude, through Cloudflare. Every request needs your sign-in.
const mode = process.env.MODE ?? "private";
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 3000);

function listFromEnv(name: string): string[] {
  return (process.env[name] ?? "").split(",").map((item) => item.trim()).filter(Boolean);
}

function optionsFor(mode: string): VexiOptions {
  if (mode === "private") return { allowedHosts: listFromEnv("ALLOWED_HOSTS") };
  if (mode === "public") {
    const access = accessConfigFromEnv(process.env);
    // Better not to start at all than to start without a sign-in.
    if (!access) throw new Error("Public mode needs PUBLIC_HOST, ACCESS_TEAM_DOMAIN, ACCESS_AUD and ACCESS_EMAILS.");
    return {
      // Claude may name its own site as the origin of a request.
      allowedHosts: [access.publicHost, "claude.ai", "claude.com"],
      accessCheck: createAccessCheck(access),
      appKeyCheck: appKeyFromEnv(process.env),
    };
  }
  throw new Error("MODE must be private or public.");
}

const config = loadConfig();
if (!config.services) console.log("No services in the config file, so services_status is off.");
// Only the signed-in public copy may read or save the owner's private notes.
const notesConfig = mode === "public" ? notesConfigFromEnv(process.env, config.notes?.blockedFiles) : null;
const notes = notesConfig ? new NotesStore(notesConfig) : null;
const server = createVexiServer({
  ...optionsFor(mode),
  services: config.services,
  homeServer: homeServerConfigFromEnv(process.env, config.homeServer?.name),
  notesGuidance: config.notes,
  notes,
  onToolCall: (tool, fromApp) => console.log(JSON.stringify({ at: new Date().toISOString(), via: fromApp ? "app" : mode, tool })),
});
server.listen(port, host, () => console.log(`Vexi (${mode}) is listening on ${host}:${port}`));

// Start listening even if GitHub is slow or unavailable.
if (notes) {
  void notes.warm().then(({ repos, failed, notes: count }) => {
    console.log(`Notes warm ${failed ? "failed" : "succeeded"}: ${repos - failed}/${repos} repos, ${failed} failed, ${count} notes.`);
  }).catch(() => console.log(`Notes warm failed: 0/${notes.repoNames.length} repos, ${notes.repoNames.length} failed, 0 notes.`));
}

// Docker sends SIGTERM to stop a container. Without this it waits 10 seconds, then kills it.
process.on("SIGTERM", () => {
  server.close();
  server.closeIdleConnections();
});
