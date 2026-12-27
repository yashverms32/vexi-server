import { z } from "zod";
import { ask, type GitHubOptions, type GitHubRepo, isRegularMarkdown, listFiles, NotesError, readBlob, shaShape, UncertainSaveError } from "./github.js";
import { createDispatcher, type DispatchConfig, instructionShape } from "./dispatch.js";
import { findProject, PROJECTS_FILE, type ProjectMatch } from "./projects.js";
import { isCalendarDate, isSavedPath, MAX_TITLE_LENGTH, MAX_TEXT_LENGTH, normalizeTopic, noteKindShape,
  noteText, parseSavedNote, renderNote, singleLine, topicError, type NoteKind, type SavedKind, type UpdateInput } from "./note-file.js";

export interface SaveConfig {
  repo: string;
  token: string;
  timeZone: string;
  dispatch?: DispatchConfig;
}

const MAX_DAILY_NOTES = 50;
const MAX_DAILY_EDITS = 100;

export const saveNoteShape = z.object({
  saved: z.boolean(),
  summary: z.string(),
  repo: z.string().nullable(),
  path: z.string().nullable(),
});
type SaveResult = z.infer<typeof saveNoteShape>;
export const updateNoteShape = z.object({ updated: z.boolean(), summary: z.string(), repo: z.string().nullable(), path: z.string().nullable() });
type UpdateResult = z.infer<typeof updateNoteShape>;
export type SavedNote = { path: string; sha: string; content: string };
const createdReply = z.object({ content: z.object({ path: z.string(), sha: shaShape }) });

export function noteClock(timeZone: string): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    });
  } catch {
    throw new Error("NOTES_TIME_ZONE must be a valid time zone.");
  }
}

export function localTime(clock: Intl.DateTimeFormat, now: number) {
  const parts = Object.fromEntries(clock.formatToParts(now).map(({ type, value }) => [type, value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}${parts.minute}${parts.second}` };
}

function looksLikeSecret(text: string): boolean {
  const key = /\b(?:github_pat_[a-z\d_]+|gh[pousr]_[a-z\d]+|sk-[a-z\d_-]{8,}|(?:AKIA|ASIA)[A-Z\d]{16}|xox[a-z]-[a-z\d-]+|AIza[a-z\d_-]{35}|GOCSPX-[a-z\d_-]+|ya29\.[a-z\d_-]+|eyJ[a-z\d_-]+\.[a-z\d_-]+\.[a-z\d_-]+|PVEAPIToken)\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b[\w.-]+@[\w.-]+![\w.-]+=[\w-]+/i;
  if (key.test(text)) return true;
  const assignment = /\b(?:passwords?|passcodes?|pins?|recovery[ _-]+codes?|api[ _-]+keys?|secret access keys?)["']?\s*[:=]\s*\S/i;
  if (assignment.test(text)) return true;
  // Allow ordinary reminders about credentials, but refuse phrases that supply their value.
  const described = /\b(?:passwords?|passcodes?|pins?|recovery[ _-]+codes?|api[ _-]+keys?|secret access keys?)\s+(?:is|are)\s+/gi;
  const ordinary = /^(?:expiring|expired|changing|changed|due|required|needed|missing|lost|forgotten|incorrect|wrong|invalid|valid|weak|strong|secure|insecure|compromised|locked|reset|not working|not set|going to expire|in|on|at|with|stored|saved|kept|too (?:short|long|weak)|up for renewal)\b/i;
  return [...text.matchAll(described)].some((match) => {
    const value = text.slice(match.index + match[0].length).trim();
    return value.length > 0 && !ordinary.test(value);
  });
}

const refused = (summary: string): SaveResult => ({ saved: false, summary, repo: null, path: null });
const unchanged = (summary: string): UpdateResult => ({ updated: false, summary, repo: null, path: null });
const titleError = (raw: string, title: string) => !title || raw.length > MAX_TITLE_LENGTH ? "Give the note a title of 1 to 100 characters." : undefined;
const textError = (raw: string, text: string) => !text || raw.length > MAX_TEXT_LENGTH ? "Give the note text of 1 to 4,000 characters." : undefined;
const dueError = (kind: SavedKind, due: string | null, date: string, previous: string | null = null) => {
  if (due !== null && !isCalendarDate(due)) return "Give the due date as a real calendar date in YYYY-MM-DD format.";
  if (due !== null && due !== previous && due < date) return "The due date cannot be before today.";
  if (kind === "reminder" && due === null) return "What day should the reminder be due? Give a date in YYYY-MM-DD format.";
};

export function createNoteWriter(config: SaveConfig, options: GitHubOptions & { now?: () => number },
  tokens: string[], onSaved: (note: SavedNote) => void, pendingFor: (path: string) => SavedNote | undefined) {
  const repo: GitHubRepo = { fullName: config.repo, token: config.token };
  const repoName = config.repo.split("/")[1]!;
  const clock = noteClock(config.timeZone);
  const now = options.now ?? Date.now;
  const dispatch = createDispatcher(config.dispatch, options);
  let queue = Promise.resolve();
  let lastDate = "";
  let edits = 0;
  const savedToday = new Set<string>();

  function serial<T>(run: () => Promise<T>): Promise<T> {
    const result = queue.then(run);
    queue = result.then(() => {}, () => {});
    return result;
  }

  function day() {
    const time = localTime(clock, now());
    if (time.date !== lastDate) {
      savedToday.clear();
      edits = 0;
      lastDate = time.date;
    }
    return time;
  }

  function secretError(...values: (string | null | undefined)[]) {
    const combined = values.filter((value) => value != null).join("\n");
    if (looksLikeSecret(combined) || tokens.some((token) => token && combined.includes(token))) {
      return "That note looks like it contains a password, key or code. Remove the secret before saving it.";
    }
  }

  async function write(path: string, content: string, sha?: string) {
    const updating = sha !== undefined;
    const reply = await ask(repo, `contents/${path}`, createdReply, options, {
      status: updating ? 200 : 201,
      body: JSON.stringify({ message: updating ? "Update a note" : "Add a note", content: Buffer.from(content).toString("base64"), ...(updating ? { sha } : {}) }),
    });
    if (reply.content.path !== path) throw new UncertainSaveError("GitHub's reply was not in the expected form.", updating);
    onSaved({ path, sha: reply.content.sha, content });
  }

  /** Reads the list as it is on GitHub now, so an edit counts from the next instruction. */
  async function matchProject(files: Awaited<ReturnType<typeof listFiles>>, wanted: string): Promise<ProjectMatch> {
    const list = files.find((file) => file.path === PROJECTS_FILE && isRegularMarkdown(file));
    if (!list) return { error: `There is no ${PROJECTS_FILE} in ${repoName}, so Vexi can't tell which project this is for. Nothing was sent.` };
    try {
      return findProject(await readBlob(repo, list.sha, list.size!, options), wanted);
    } catch (error) {
      return { error: `${error instanceof NotesError ? error.message : "Vexi could not read the project list."} Nothing was sent.` };
    }
  }

  async function save(rawTitle: string, rawText: string, kind: SavedKind, due?: string, rawTopic?: string, rawProject?: string, rawThread?: string): Promise<SaveResult> {
    const title = singleLine(rawTitle);
    const text = noteText(rawText);
    const thread = rawThread === undefined ? undefined : singleLine(rawThread);
    const topic = rawTopic === undefined ? undefined : normalizeTopic(rawTopic);
    const error = titleError(rawTitle, title) ?? textError(rawText, text) ?? secretError(title, text, rawTopic, topic, rawThread, thread) ??
      (rawTopic === undefined ? undefined : topicError(rawTopic));
    if (error) return refused(error);
    if (rawThread !== undefined && (!thread || rawThread.length > MAX_TITLE_LENGTH)) return refused("Give the thread a one-line name of 1 to 100 characters.");
    const { date, time } = day();
    const dateError = dueError(kind, due ?? null, date);
    if (dateError) return refused(dateError);
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50).replace(/-+$/, "") || "note";
    const path = `notes/${date}-${time}-${slug}.md`;
    const fields = new Map([["title", JSON.stringify(title)], ["type", "inbox"], ["status", "active"], ["created", date], ["source", "vexi"], ["kind", kind]]);
    if (due !== undefined) fields.set("due", due);
    if (topic !== undefined) fields.set("topic", topic);
    let files;
    try {
      // Check the current listing on every save, even when the search cache is fresh.
      files = await listFiles(repo, options);
    } catch (error) {
      const detail = error instanceof NotesError ? error.message : "Vexi could not load the notes listing.";
      return refused(`${detail} The note was not saved because Vexi could not check the daily limit.`);
    }
    if (rawProject !== undefined) {
      const project = await matchProject(files, rawProject);
      if ("error" in project) return refused(project.error);
      fields.set("project", JSON.stringify(project.name));
    }
    if (thread !== undefined) fields.set("thread", JSON.stringify(thread));
    const content = renderNote(fields, title, text);
    const today = new Set(savedToday);
    for (const file of files) {
      if (file.type === "blob" && file.path.startsWith(`notes/${date}-`) && /^notes\/\d{4}-\d{2}-\d{2}-\d{6}-[a-z0-9-]+\.md$/.test(file.path)) today.add(file.path);
    }
    if (today.size >= MAX_DAILY_NOTES) return refused("The daily limit of 50 notes has been reached. Try again tomorrow.");
    if (today.has(path)) return refused("A note with that file name already exists. The note was not saved.");
    try {
      // Omitting sha makes GitHub refuse to overwrite an existing file.
      await write(path, content);
      savedToday.add(path);
      return { saved: true, summary: "The note was saved.", repo: repoName, path };
    } catch (error) {
      // A lost reply might hide a successful write from the next listing too.
      if (error instanceof UncertainSaveError) savedToday.add(path);
      return refused(error instanceof NotesError ? error.message : "Vexi could not save the note.");
    }
  }

  async function update(input: UpdateInput): Promise<UpdateResult> {
    if (!isSavedPath(input.path)) return unchanged("Choose the exact path of a saved Vexi note under notes/.");
    if ([input.title, input.text, input.kind, input.due, input.topic, input.done].every((value) => value === undefined)) {
      return unchanged("Say what you want to change about the note.");
    }
    if (input.kind !== undefined && !noteKindShape.safeParse(input.kind).success) return unchanged("Choose note, reminder or task as the kind.");
    const { date } = day();
    if (edits >= MAX_DAILY_EDITS) return unchanged("The daily limit of 100 edits has been reached. Try again tomorrow.");
    try {
      const files = await listFiles(repo, options);
      const file = files.find((entry) => entry.path === input.path && isRegularMarkdown(entry));
      if (!file) return unchanged("That exact saved note could not be found in GitHub's current listing. Look again before asking to edit it.");
      // A lagging listing must not undo a save or another edit Vexi just made.
      const pending = pendingFor(file.path);
      if (pending && pending.sha !== file.sha) return unchanged("GitHub's listing has not caught up with the latest change. Look again before asking to edit it.");
      const content = await readBlob(repo, file.sha, file.size!, options);
      const note = parseSavedNote(content);
      if (!note?.valid) return unchanged("That file does not have the expected Vexi note front matter. It was not changed.");
      const title = input.title === undefined ? note.title : singleLine(input.title);
      const text = input.text === undefined ? note.text : noteText(input.text);
      const kind = input.kind ?? note.kind;
      const due = input.due === undefined ? note.due : input.due;
      const topic = input.topic === undefined ? note.topic : input.topic === null ? null : normalizeTopic(input.topic);
      const status = input.done === undefined ? note.status : input.done ? "done" : "active";
      const error = (input.title === undefined ? undefined : titleError(input.title, title)) ??
        (input.text === undefined ? undefined : textError(input.text, text)) ??
        // Only new wording is checked, so an old note can always be finished or re-dated.
        ((input.title ?? input.text ?? input.topic) == null ? undefined : secretError(title, text, input.topic, topic, note.thread)) ??
        (typeof input.topic === "string" ? topicError(input.topic) : undefined) ?? dueError(kind, due, date, note.due);
      if (error) return unchanged(error);
      if (title === note.title && text === note.text && kind === note.kind && due === note.due && topic === note.topic && status === note.status) {
        return unchanged("Nothing would change about this note.");
      }
      const fields = note.fields;
      if (title !== note.title) fields.set("title", JSON.stringify(title));
      if (kind !== note.kind) fields.set("kind", kind);
      if (status !== note.status) fields.set("status", status);
      if (due !== note.due) { if (due === null) fields.delete("due"); else fields.set("due", due); }
      if (topic !== note.topic) { if (topic === null) fields.delete("topic"); else fields.set("topic", topic); }
      fields.set("updated", date);
      // Keep the actual listed path and sha. GitHub refuses the PUT if the file changed since this read.
      await write(file.path, renderNote(fields, title, text, note.newline, note.separator), file.sha);
      edits++;
      return { updated: true, summary: "The note was changed. GitHub keeps the old version.", repo: repoName, path: file.path };
    } catch (error) {
      if (error instanceof UncertainSaveError) edits++;
      return unchanged(error instanceof NotesError ? error.message : "Vexi could not change the note.");
    }
  }

  return {
    save: (title: string, text: string, kind: NoteKind = "note", due?: string, topic?: string) => serial(() =>
      noteKindShape.safeParse(kind).success ? save(title, text, kind, due, topic) : Promise.resolve(refused("Choose note, reminder or task as the kind."))),
    update: (input: UpdateInput) => serial(() => update(input)),
    sendInstruction: (title: string, text: string, project: string, thread?: string) => serial(async (): Promise<z.infer<typeof instructionShape>> => {
      const result = await save(title, text, "instruction", undefined, undefined, project, thread);
      if (!result.saved) return { saved: false, started: false, summary: result.summary, path: null };
      const start = await dispatch(localTime(clock, now()).date);
      return { saved: true, path: result.path, ...start };
    }),
  };
}
