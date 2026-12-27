import { z } from "zod";
import { capitalize } from "./config.js";

// Asks Proxmox on the home server how it is doing. Every request is a GET, and the key
// should belong to a user with the read-only PVEAuditor role, so Vexi can look
// at the server but never change it.

const HOUR = 3600;
/** The nightly backup should never be older than this. */
const BACKUP_MAX_AGE_HOURS = 26;
const MEMORY_WARN_PERCENT = 90;
const DISK_WARN_PERCENT = 85;

export interface HomeServerConfig {
  name?: string;
  /** For example https://orion.example.org, without a path. */
  url: string;
  /** user@realm!tokenname=secret, as Proxmox shows it. Never log this. */
  token: string;
}

export interface HomeServerOptions {
  timeoutMs?: number;
  /** Tests pass fakes for these two. */
  fetchFn?: typeof fetch;
  now?: () => number;
}

export const homeServerStatusShape = z.object({
  checkedAt: z.string(),
  summary: z.string(),
  warnings: z.array(z.string()),
  host: z
    .object({
      cpuPercent: z.number(),
      memoryPercent: z.number(),
      memoryTotalGb: z.number(),
      systemDiskPercent: z.number(),
      uptimeHours: z.number(),
    })
    .nullable(),
  guests: z.array(z.object({ id: z.number(), name: z.string(), kind: z.enum(["container", "vm"]), running: z.boolean() })),
  storage: z.array(z.object({ name: z.string(), usedPercent: z.number() })),
  lastBackup: z.object({ finishedAt: z.string(), hoursAgo: z.number(), ok: z.boolean() }).nullable(),
});
export type HomeServerStatus = z.infer<typeof homeServerStatusShape>;

// The parts of Proxmox's replies that Vexi uses. Anything else is dropped.
const resourcesReply = z.object({
  data: z.array(
    z.object({
      type: z.string(),
      node: z.string().optional(),
      status: z.string().optional(),
      vmid: z.number().optional(),
      name: z.string().optional(),
      template: z.union([z.number(), z.boolean()]).optional(),
      storage: z.string().optional(),
      cpu: z.number().optional(),
      mem: z.number().optional(),
      maxmem: z.number().optional(),
      disk: z.number().optional(),
      maxdisk: z.number().optional(),
      uptime: z.number().optional(),
    }),
  ),
});
const tasksReply = z.object({
  data: z.array(z.object({ endtime: z.number().optional(), status: z.string().optional() })),
});

/** An error whose message is safe to show, because we wrote it ourselves. */
class HomeServerError extends Error {}

const percent = (used = 0, total = 0) => (total > 0 ? Math.round((used / total) * 100) : 0);
/** Names are typed by people, so keep only characters a name needs. */
const cleanName = (name: string) => name.replace(/[^\w.-]/g, "").slice(0, 40);

async function ask<T>(
  config: HomeServerConfig,
  path: string,
  shape: z.ZodType<T>,
  { timeoutMs = 8000, fetchFn = fetch }: HomeServerOptions,
): Promise<T> {
  const name = config.name ?? "the home server";
  let response: Response;
  try {
    response = await fetchFn(`${config.url.replace(/\/+$/, "")}/api2/json${path}`, {
      headers: { Authorization: `PVEAPIToken=${config.token}` },
      // Following a redirect could hand the key to another server.
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    throw new HomeServerError(timedOut ? `${capitalize(name)} did not answer in time.` : `Vexi could not connect to ${name}.`);
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => {});
    throw new HomeServerError(`${capitalize(name)} refused Vexi's key.`);
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw new HomeServerError(`${capitalize(name)} answered with HTTP ${response.status}.`);
  }
  const parsed = shape.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) throw new HomeServerError(`${capitalize(name)}'s reply was not in the expected form.`);
  return parsed.data;
}

const failed = (checkedAt: string, summary: string): HomeServerStatus => ({
  checkedAt,
  summary,
  warnings: [summary],
  host: null,
  guests: [],
  storage: [],
  lastBackup: null,
});

export async function getHomeServerStatus(config: HomeServerConfig, options: HomeServerOptions = {}): Promise<HomeServerStatus> {
  const name = config.name ?? "the home server";
  const now = (options.now ?? Date.now)();
  const checkedAt = new Date(now).toISOString();

  try {
    const resources = (await ask(config, "/cluster/resources", resourcesReply, options)).data;
    // The home server is a single server, so there is exactly one node.
    const node = resources.find((r) => r.type === "node");
    if (!node?.node || node.maxmem === undefined) {
      return failed(checkedAt, `Vexi's key works, but it isn't allowed to see ${name}'s status.`);
    }

    const backups = (
      await ask(config, `/nodes/${encodeURIComponent(node.node)}/tasks?typefilter=vzdump&limit=1`, tasksReply, options)
    ).data;

    const host = {
      cpuPercent: Math.round((node.cpu ?? 0) * 100),
      memoryPercent: percent(node.mem, node.maxmem),
      memoryTotalGb: Math.round(node.maxmem / 1024 ** 3),
      systemDiskPercent: percent(node.disk, node.maxdisk),
      uptimeHours: Math.round((node.uptime ?? 0) / HOUR),
    };
    const guests = resources
      .filter((r) => (r.type === "lxc" || r.type === "qemu") && r.vmid !== undefined && !r.template)
      .map((r): HomeServerStatus["guests"][number] => ({
        id: r.vmid!, name: cleanName(r.name ?? ""), kind: r.type === "lxc" ? "container" : "vm", running: r.status === "running",
      }))
      .sort((a, b) => a.id - b.id);
    const storage = resources
      .filter((r) => r.type === "storage" && r.storage && r.maxdisk)
      .map((r) => ({ name: cleanName(r.storage!), usedPercent: percent(r.disk, r.maxdisk) }));

    const last = backups[0];
    const lastBackup = last?.endtime
      ? {
          finishedAt: new Date(last.endtime * 1000).toISOString(),
          hoursAgo: Math.round((now / 1000 - last.endtime) / HOUR),
          ok: last.status === "OK",
        }
      : null;

    const warnings: string[] = [];
    if (host.memoryPercent >= MEMORY_WARN_PERCENT) warnings.push(`Memory is ${host.memoryPercent}% full.`);
    if (host.systemDiskPercent >= DISK_WARN_PERCENT) warnings.push(`The system disk is ${host.systemDiskPercent}% full.`);
    for (const s of storage) {
      if (s.usedPercent >= DISK_WARN_PERCENT) warnings.push(`Storage ${s.name} is ${s.usedPercent}% full.`);
    }
    if (!lastBackup) warnings.push("No finished backup was found.");
    else if (!lastBackup.ok) warnings.push("The last backup did not finish cleanly.");
    else if (lastBackup.hoursAgo > BACKUP_MAX_AGE_HOURS) {
      warnings.push(`The last backup is ${lastBackup.hoursAgo} hours old.`);
    }

    const running = guests.filter((g) => g.running).length;
    const summary =
      `${capitalize(name)} is up, with ${running} of ${guests.length} containers and VMs running. ` +
      (warnings.length ? warnings.join(" ") : "Nothing needs attention.");
    return { checkedAt, summary, warnings, host, guests, storage, lastBackup };
  } catch (error) {
    if (error instanceof HomeServerError) return failed(checkedAt, error.message);
    throw error;
  }
}

/** Reads the settings. Returns null when the home server isn't set up, so the tool is left out. */
export function homeServerConfigFromEnv(env: NodeJS.ProcessEnv, name = "the home server"): HomeServerConfig | null {
  const url = env.PROXMOX_URL?.trim();
  const token = env.PROXMOX_TOKEN?.trim();
  if (!url && !token) return null;
  if (!url || !token) throw new Error("Set both PROXMOX_URL and PROXMOX_TOKEN, or neither.");
  if (!url.startsWith("https://")) throw new Error("PROXMOX_URL must start with https://, so the key is never sent in the clear.");
  return { url, token, name };
}
