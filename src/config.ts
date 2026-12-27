import { readFileSync } from "node:fs";
import { z } from "zod";

const line = (max: number) => z.string().min(1).max(max)
  .refine((s) => !!s.trim() && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(s));
const name = line(40);
const phrase = line(200);
const url = z.string().refine((value) => {
  try {
    const parsed = new URL(value);
    return ["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password;
  } catch { return false; }
});
const path = phrase.refine((value) => value.split(".").every(Boolean));
// Validate entries before rebuilding the map, including an own "__proto__" key.
const expectedJson = z.preprocess((value) =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? Object.entries(value) : null,
  z.array(z.tuple([path, z.union([z.string(), z.number(), z.boolean()])])).max(10)
).transform((entries) => Object.fromEntries(entries));
const service = z.strictObject({
  name, url,
  expectStatus: z.number().int().min(100).max(599).default(200),
  expectJson: expectedJson.optional(),
  behindLogin: z.boolean().optional(),
});
const schema = z.strictObject({
  services: z.strictObject({
    name, about: phrase,
    list: z.array(service).min(1).max(30)
      .refine((list) => new Set(list.map((s) => s.name.toLowerCase())).size === list.length),
  }).optional(),
  homeServer: z.strictObject({ name }).optional(),
  notes: z.strictObject({
    about: phrase.optional(),
    startWith: phrase.optional(),
    blockedFiles: z.array(phrase.refine((value) =>
      // Only Markdown notes are ever read, so any other name would block nothing.
      value === value.trim() && /[^\\/]\.md$/i.test(value) && !/[\\/]/.test(value))).max(100).optional(),
  }).optional(),
});
export type Config = z.infer<typeof schema>;
export type Service = z.infer<typeof service>;
export type ServicesConfig = NonNullable<Config["services"]>;

export function capitalize(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

export function parseConfig(text: string): Config {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new Error("Invalid config file: malformed JSON."); }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    // Only show schema field names, never arbitrary keys or values from the file.
    const fields = parsed.error.issues.map((issue) => {
      const parts = issue.path;
      const end = parts.indexOf("expectJson");
      const field = (end < 0 ? parts : parts.slice(0, end + 1)).join(".") || "root";
      return issue.code === "unrecognized_keys" ? `${field} (unknown field)` : field;
    });
    throw new Error("Invalid config file: " + [...new Set(fields)].join(", ") + ".");
  }
  return parsed.data;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const file = env.CONFIG_FILE ?? "config/vexi.json";
  let text: string;
  try { text = readFileSync(file, "utf8"); }
  catch (error) {
    if (env.CONFIG_FILE === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error("Cannot read config file (CONFIG_FILE).");
  }
  return parseConfig(text);
}
