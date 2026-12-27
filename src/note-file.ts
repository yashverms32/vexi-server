import { z } from "zod";

export const MAX_TITLE_LENGTH = 100;
export const MAX_TEXT_LENGTH = 4000;
export const noteKindShape = z.enum(["note", "reminder", "task"]);
export const savedKindShape = z.enum(["note", "reminder", "task", "instruction"]);
export type NoteKind = z.infer<typeof noteKindShape>;
export type SavedKind = z.infer<typeof savedKindShape>;
export const noteStatusShape = z.enum(["active", "done"]);
export const updateInputShape = z.object({
  path: z.string(), title: z.string().optional(), text: z.string().optional(), kind: noteKindShape.optional(),
  due: z.string().nullable().optional(), topic: z.string().nullable().optional(), done: z.boolean().optional(),
});
export type UpdateInput = z.infer<typeof updateInputShape>;

export function isCalendarDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !value.startsWith("0000-") && z.iso.date().safeParse(value).success;
}

export function singleLine(value: string): string {
  return value.replace(/\r\n|[\r\n\u0085\u2028\u2029]/g, " ")
    .replace(/[\p{Cc}\p{Cf}\uD800-\uDFFF\uFFFE\uFFFF]/gu, "").trim();
}

export const noteText = (value: string) => value.replace(/\r\n?/g, "\n").trim();
export const normalizeTopic = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const validTopic = (value: string) => value.length >= 1 && value.length <= 30 && value === normalizeTopic(value);
export const topicError = (value: string) => validTopic(normalizeTopic(value)) ? undefined : "Give the topic 1 to 30 lowercase letters, digits or hyphens.";

export function isSavedPath(path: string): boolean {
  const match = path.match(/^notes\/(\d{4}-\d{2}-\d{2})-(?:[01]\d|2[0-3])[0-5]\d[0-5]\d-([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/);
  return !!match && match[0] === path && isCalendarDate(match[1]!) && match[2]!.length <= 50;
}

function quotedString(value: string | undefined): string | null {
  try {
    const parsed: unknown = JSON.parse(value ?? "");
    return typeof parsed === "string" && parsed.length > 0 && parsed.length <= MAX_TITLE_LENGTH && parsed === singleLine(parsed) ? parsed : null;
  } catch { return null; }
}

function headerFrom(fields: Map<string, string>, newline: string) {
  return ["---", ...[...fields].map(([key, value]) => `${key}: ${value}`), "---", ""].join(newline);
}

/** Parse just the single-line fields Vexi writes. Keep the original body for edits. */
export function parseSavedNote(content: string) {
  const header = content.match(/^---(\r?\n)([\s\S]*?)\r?\n---\r?\n/);
  if (!header) return null;
  const newline = header[1]!;
  const fields = new Map<string, string>();
  for (const line of header[2]!.split(/\r?\n/)) {
    const field = line.match(/^(title|type|status|created|source|kind|due|topic|updated|project|thread): (.+)$/);
    if (!field || fields.has(field[1]!)) return null;
    fields.set(field[1]!, field[2]!);
  }
  const title = quotedString(fields.get("title"));
  const created = fields.get("created");
  const status = noteStatusShape.safeParse(fields.get("status"));
  const heading = content.slice(header[0].length).match(/^# ([^\r\n]*)(\r?\n\r?\n)/);
  if (title === null || !created || !isCalendarDate(created) || !status.success || heading?.[1] !== title ||
    fields.get("type") !== "inbox" || fields.get("source") !== "vexi" || headerFrom(fields, newline) !== header[0]) return null;
  const kind = savedKindShape.safeParse(fields.get("kind") ?? "note");
  const due = fields.get("due");
  const topic = fields.get("topic");
  const updated = fields.get("updated");
  const thread = quotedString(fields.get("thread"));
  // Invalid optional values can still be listed as an ordinary note, but can't be edited.
  const valid = kind.success && (due === undefined ? kind.data !== "reminder" : fields.has("kind") && isCalendarDate(due) && due >= created) &&
    (topic === undefined || validTopic(topic)) && (updated === undefined || isCalendarDate(updated)) &&
    (!fields.has("thread") || thread !== null) && (!fields.has("project") || quotedString(fields.get("project")) !== null);
  return { title, created, status: status.data, fields, newline, separator: heading[2]!,
    text: content.slice(header[0].length + heading[0].length), valid,
    kind: valid ? kind.data : "note" as SavedKind, due: valid ? due ?? null : null,
    topic: valid ? topic ?? null : null, thread };
}

export function renderNote(fields: Map<string, string>, title: string, text: string, newline = "\n", separator = "\n\n"): string {
  return `${headerFrom(fields, newline)}# ${title}${separator}${text}`;
}
