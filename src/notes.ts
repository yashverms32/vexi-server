import { z } from "zod";
import { type GitHubRepo, isRegularMarkdown, listFiles, NotesError, readBlob } from "./github.js";
import { dispatchConfigFromEnv, validateDispatch } from "./dispatch.js";
import { isCalendarDate, normalizeTopic, noteStatusShape, parseSavedNote, savedKindShape, topicError, type SavedKind } from "./note-file.js";
import { createNoteWriter, localTime, noteClock, type SaveConfig, type SavedNote } from "./save.js";

const MAX_PART_LENGTH = 20_000;
const REFRESH_MS = 60_000;
const RETRY_MS = 15_000;
/** How long GitHub's listing gets to catch up with a save before it is believed. */
const PENDING_MS = 5 * 60_000;
const MAX_DOWNLOADS = 8;
const NOT_FOUND = "There is no such note, or Vexi isn't allowed to read it.";

export interface NotesConfig {
  repos: string[];
  blockedFiles: string[];
  token: string;
  save?: SaveConfig;
}

export interface NotesOptions {
  fetchFn?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

const shortName = (repo: string) => repo.split("/")[1]!;
const fileName = (path: string) => path.split("/").at(-1)!;
const blocked = (path: string, names: string[]) => names.some((name) => name.toLowerCase() === fileName(path).toLowerCase());

export function notesConfigFromEnv(env: NodeJS.ProcessEnv, blockedFiles?: string[]): NotesConfig | null {
  const names = env.NOTES_REPOS?.trim();
  const token = env.NOTES_GITHUB_TOKEN?.trim() ?? "";
  const saveRepo = env.SAVE_REPO?.trim();
  const saveToken = env.SAVE_GITHUB_TOKEN?.trim();
  const timeZone = env.NOTES_TIME_ZONE?.trim() || "America/New_York";
  const dispatch = dispatchConfigFromEnv(env);
  noteClock(timeZone);
  if (Boolean(names) !== Boolean(token)) throw new Error("Set both NOTES_REPOS and NOTES_GITHUB_TOKEN, or neither.");
  if (Boolean(saveRepo) !== Boolean(saveToken)) throw new Error("Set both SAVE_REPO and SAVE_GITHUB_TOKEN, or neither.");
  if (!names && !saveRepo) return null;
  const repos = names ? names.split(",").map((name) => name.trim()) : [];
  if (blockedFiles === undefined) throw new Error("Set notes.blockedFiles in the config file, or [] to allow every Markdown file.");
  const config: NotesConfig = { repos, token, blockedFiles, ...(saveRepo && saveToken ? { save: { repo: saveRepo, token: saveToken, timeZone, ...(dispatch ? { dispatch } : {}) } } : {}) };
  validateConfig(config);
  return config;
}

function validateConfig(config: NotesConfig): void {
  if (config.repos.length || !config.save) validateRepos(config.repos);
  if (config.save) {
    validateRepos([config.save.repo], "SAVE_REPO");
    if (config.repos.some((repo) => shortName(repo).toLowerCase() === shortName(config.save!.repo).toLowerCase())) {
      throw new Error("SAVE_REPO must have a different repository name from every NOTES_REPOS entry, ignoring case.");
    }
    if (!config.save.token || config.save.token === config.token) throw new Error("SAVE_GITHUB_TOKEN must be a separate key for SAVE_REPO.");
    if (config.save.dispatch) {
      validateDispatch(config.save.dispatch);
      if ([config.token, config.save.token].includes(config.save.dispatch.token)) throw new Error("DISPATCH_TOKEN must be a separate key for Claude.");
    }
  }
}

function validateRepos(repos: string[], setting = "NOTES_REPOS"): void {
  // GitHub owner names use letters, numbers and single hyphens. Repo names also allow dots and underscores.
  const pattern = /^[a-z\d]+(?:-[a-z\d]+)*\/[a-z\d._-]+$/i;
  if (!repos.length || repos.some((repo) => !pattern.test(repo) || repo.split("/")[0]!.length > 39 ||
    shortName(repo).length > 100 || [".", ".."].includes(shortName(repo)))) {
    throw new Error(`${setting} must contain ${setting === "SAVE_REPO" ? "one GitHub owner/name pair" : "comma-separated GitHub owner/name pairs"}.`);
  }
  if (new Set(repos.map((repo) => shortName(repo).toLowerCase())).size !== repos.length) {
    throw new Error("NOTES_REPOS must have distinct repository names, ignoring case.");
  }
}

const repoStatusShape = z.object({
  repo: z.string(),
  state: z.enum(["fresh", "stale", "unavailable"]),
  checkedAt: z.string().nullable(),
  detail: z.string(),
});
type RepoStatus = z.infer<typeof repoStatusShape>;

export const notesSearchShape = z.object({
  summary: z.string(),
  repos: z.array(repoStatusShape),
  results: z.array(z.object({ repo: z.string(), path: z.string(), title: z.string(), excerpt: z.string() })),
});
export const noteReadShape = z.object({
  summary: z.string(),
  repo: repoStatusShape.nullable(),
  note: z.object({ repo: z.string(), path: z.string(), title: z.string(), content: z.string(), part: z.number(), totalParts: z.number() }).nullable(),
});

const savedEntryShape = z.object({
  repo: z.string(), path: z.string(), title: z.string(), kind: savedKindShape, status: noteStatusShape, topic: z.string().nullable(),
  due: z.string().nullable(), created: z.string().nullable(), excerpt: z.string(),
});
export const savedListShape = z.object({
  summary: z.string(), repos: z.array(repoStatusShape), results: z.array(savedEntryShape),
  total: z.number().int().nonnegative(), truncated: z.boolean(),
});

interface Snapshot {
  files: { path: string; sha: string }[];
  blobs: Map<string, string>;
  checkedAt: string;
}

interface Repo extends GitHubRepo {
  pending: Map<string, SavedNote & { savedAt: number }>;
  snapshot?: Snapshot;
  nextCheck: number;
  failure?: string;
  refreshing?: Promise<void>;
}

const FILLER_WORDS = new Set("a an and are as at be by can could do does for from how i in is it me my of on or our please should tell that the this to was were what when where which who why will with would you your".split(" "));
const wordsIn = (text: string) => [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
const matchingWords = (text: string, words: string[]) => words.filter((word) => text.toLowerCase().includes(word));
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function headingsIn(lines: string[]): string[] {
  // YAML front matter ends with dashes, which would otherwise look like a heading.
  const frontMatterEnd = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  if (frontMatterEnd > 0) lines = lines.slice(frontMatterEnd + 1);
  return lines.flatMap((line, index) => {
    const heading = line.match(/^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    if (heading) return [heading[1]!];
    if (line.trim() && /^ {0,3}(?:=+|-+)\s*$/.test(lines[index + 1] ?? "")) return [line.trim()];
    return [];
  });
}

function savedEntry(repo: string, path: string, content: string): z.infer<typeof savedEntryShape> {
  const parsed = parseSavedNote(content);
  if (parsed) return { repo, path, title: parsed.title, kind: parsed.kind, due: parsed.due, created: parsed.created,
    topic: parsed.topic, status: parsed.status, excerpt: parsed.text.replace(/\r\n/g, "\n").trim().slice(0, 300) };
  const lines = content.split(/\r?\n/);
  const end = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  const body = end > 0 ? lines.slice(end + 1) : lines;
  const title = headingsIn(body)[0] ?? fileName(path);
  // The first heading is the title, not part of the preview.
  const first = body.findIndex((line) => line.trim());
  if (first >= 0 && /^ {0,3}#{1,6}\s+/.test(body[first]!)) body.splice(first, 1);
  else if (first >= 0 && /^ {0,3}(?:=+|-+)\s*$/.test(body[first + 1] ?? "")) body.splice(first, 2);
  return { repo, path, title, kind: "note", due: null, created: null, topic: null, status: "active", excerpt: body.join("\n").trim().slice(0, 300) };
}

function excerptFrom(lines: string[], words: string[]): string {
  let best = lines.find((line) => line.trim()) ?? "";
  let bestScore = 0;
  for (const line of lines) {
    const score = matchingWords(line, words).length;
    if (score > bestScore) {
      best = line;
      bestScore = score;
    }
  }
  best = best.trim();
  const positions = matchingWords(best, words).map((word) => best.toLowerCase().indexOf(word));
  const start = positions.length ? Math.max(0, Math.min(...positions) - 80) : 0;
  return (start ? "…" : "") + best.slice(start, start + 298) + (best.length > start + 298 ? "…" : "");
}

function rankNote(repo: string, path: string, content: string, words: string[]) {
  const lines = content.split(/\r?\n/);
  const headings = headingsIn(lines);
  const nameMatches = matchingWords(fileName(path), words);
  const pathMatches = matchingWords(path, words);
  const headingMatches = matchingWords(headings.join("\n"), words);
  const bodyMatches = matchingWords(content, words);
  const matches = new Set([...pathMatches, ...bodyMatches]).size;
  const score = nameMatches.length * 16 + pathMatches.length * 12 + headingMatches.length * 6 + bodyMatches.length * 2;
  return {
    matches,
    score: /(?:^|\/)archive\//i.test(path) ? score / 2 : score,
    result: { repo, path, title: headings[0] ?? fileName(path), excerpt: excerptFrom(lines, words) },
  };
}

function splitParts(content: string): string[] {
  const parts: string[] = [];
  for (let start = 0; start < content.length;) {
    let end = Math.min(start + MAX_PART_LENGTH, content.length);
    if (end < content.length) {
      const newline = content.lastIndexOf("\n", end - 1);
      if (newline >= start) end = newline + 1;
      // Leave a surrogate pair together when a long line has to be cut.
      else if (/[\uD800-\uDBFF]/.test(content[end - 1]!)) end--;
    }
    parts.push(content.slice(start, end));
    start = end;
  }
  return parts.length ? parts : [""];
}

/** One store lives as long as Vexi does, so separate MCP requests share the same notes. */
export class NotesStore {
  readonly repoNames: string[];
  readonly save?: ReturnType<typeof createNoteWriter>["save"];
  readonly update?: ReturnType<typeof createNoteWriter>["update"];
  readonly sendInstruction?: ReturnType<typeof createNoteWriter>["sendInstruction"];
  readonly saveRepoName?: string;
  private readonly saveRepo?: Repo;
  private readonly saveClock?: Intl.DateTimeFormat;
  private readonly repos: Repo[];
  private readonly now: () => number;
  private downloads = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly config: NotesConfig, private readonly options: NotesOptions = {}) {
    validateConfig(config);
    this.repos = config.repos.map((fullName) => ({ fullName, token: config.token, nextCheck: -Infinity, pending: new Map() }));
    if (config.save) {
      const repo: Repo = { fullName: config.save.repo, token: config.save.token, nextCheck: -Infinity, pending: new Map() };
      this.repos.push(repo);
      this.saveRepo = repo;
      this.saveRepoName = shortName(repo.fullName);
      this.saveClock = noteClock(config.save.timeZone);
      const writer = createNoteWriter(config.save, options, [config.token, config.save.token, config.save.dispatch?.token ?? "", config.save.dispatch?.url ?? ""],
        (note) => repo.pending.set(note.path, { ...note, savedAt: this.now() }), (path) => {
          const pending = repo.pending.get(path);
          return pending && this.now() - pending.savedAt < PENDING_MS ? pending : undefined;
        });
      this.save = writer.save;
      this.update = writer.update;
      this.sendInstruction = writer.sendInstruction;
    }
    this.repoNames = this.repos.map((repo) => shortName(repo.fullName));
    this.now = options.now ?? Date.now;
  }

  private notesIn(repo: Repo): { path: string; content: string }[] {
    const notes = new Map(repo.snapshot?.files.map(({ path, sha }) => [path, { path, content: repo.snapshot!.blobs.get(sha)! }]));
    // A successful save is visible while GitHub's listing catches up.
    for (const note of repo.pending.values()) notes.set(note.path, note);
    return [...notes.values()].filter((note) => !blocked(note.path, this.config.blockedFiles));
  }

  private async download(repo: Repo, sha: string, size: number): Promise<string> {
    // Share the eight download slots across repos, even when both refresh together.
    if (this.downloads >= MAX_DOWNLOADS) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.downloads++;
    try {
      return await readBlob(repo, sha, size, this.options);
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.downloads--;
    }
  }

  private async load(repo: Repo): Promise<void> {
    const started = this.now();
    try {
      const listing = await listFiles(repo, this.options);
      const files = listing.filter((file) => !blocked(file.path, this.config.blockedFiles) && isRegularMarkdown(file));
      const blobs = new Map<string, string>();
      const missing = new Map<string, number>();
      for (const file of files) {
        const pending = repo.pending.get(file.path);
        const cached = repo.snapshot?.blobs.get(file.sha) ?? (pending?.sha === file.sha ? pending.content : undefined);
        if (cached !== undefined) blobs.set(file.sha, cached);
        else missing.set(file.sha, file.size!);
      }
      const entries = [...missing];
      for (let i = 0; i < entries.length; i += MAX_DOWNLOADS) {
        const batch = await Promise.allSettled(entries.slice(i, i + MAX_DOWNLOADS).map(async ([sha, size]) => {
          blobs.set(sha, await this.download(repo, sha, size));
        }));
        const failed = batch.find((result) => result.status === "rejected");
        if (failed?.status === "rejected") throw failed.reason;
      }
      // Only replace the previous copy after every blob is ready. Removed blobs are dropped here too.
      repo.snapshot = { files: files.map(({ path, sha }) => ({ path, sha })), blobs, checkedAt: new Date(this.now()).toISOString() };
      // A refresh that started before a save or edit may not know about the latest sha.
      const listed = new Set(files.map((file) => `${file.path}:${file.sha}`));
      for (const note of repo.pending.values()) {
        // After a while a missing or different file means the owner deleted or edited it on GitHub.
        if (listed.has(`${note.path}:${note.sha}`) || started - note.savedAt >= PENDING_MS) repo.pending.delete(note.path);
      }
      repo.failure = undefined;
      repo.nextCheck = this.now() + REFRESH_MS;
    } catch (error) {
      repo.failure = error instanceof NotesError ? error.message : "Vexi could not refresh the notes.";
      repo.nextCheck = Math.max(started + REFRESH_MS, this.now() + RETRY_MS);
    }
  }

  private refresh(repo: Repo): Promise<void> {
    if (repo.refreshing) return repo.refreshing;
    if (this.now() < repo.nextCheck) return Promise.resolve();
    repo.refreshing = this.load(repo).finally(() => { repo.refreshing = undefined; });
    return repo.refreshing;
  }

  private status(repo: Repo): RepoStatus {
    return {
      repo: shortName(repo.fullName),
      state: repo.failure ? (repo.snapshot || repo.pending.size ? "stale" : "unavailable") : "fresh",
      checkedAt: repo.snapshot?.checkedAt ?? null,
      detail: repo.failure
        ? `${repo.failure}${repo.snapshot ? ` Notes may be out of date. Last checked ${repo.snapshot.checkedAt}.` : repo.pending.size ? " Recently saved notes are available." : " No saved notes are available."}`
        : "Notes checked successfully.",
    };
  }

  async warm(): Promise<{ repos: number; failed: number; notes: number }> {
    await Promise.all(this.repos.map((repo) => this.refresh(repo)));
    return {
      repos: this.repos.length,
      failed: this.repos.filter((repo) => repo.failure).length,
      notes: this.repos.reduce((count, repo) => count + this.notesIn(repo).length, 0),
    };
  }

  async search(query: string): Promise<z.infer<typeof notesSearchShape>> {
    const allWords = wordsIn(query.slice(0, 200));
    const useful = allWords.filter((word) => !FILLER_WORDS.has(word));
    const words = useful.length ? useful : allWords;
    await this.warm();
    const repos = this.repos.map((repo) => this.status(repo));
    const ranked = this.repos.flatMap((repo) => this.notesIn(repo).map(({ path, content }) =>
      rankNote(shortName(repo.fullName), path, content, words)));
    const results = ranked.filter((note) => note.matches > 0).sort((a, b) =>
      b.matches - a.matches || b.score - a.score || compare(a.result.repo, b.result.repo) || compare(a.result.path, b.result.path))
      .slice(0, 8).map((note) => note.result);
    const warnings = repos.filter((repo) => repo.state !== "fresh").map((repo) => `${repo.repo}: ${repo.detail}`);
    return { summary: [`${results.length} matching notes.`, ...warnings].join(" "), repos, results };
  }

  async listSaved(kind?: SavedKind, dueBy?: string, includeDone = false, topic?: string): Promise<z.infer<typeof savedListShape>> {
    const repo = this.saveRepo;
    if (!repo) return { summary: "Saving is not configured.", repos: [], results: [], total: 0, truncated: false };
    await this.refresh(repo);
    const status = this.status(repo);
    const repos = [status];
    if (dueBy !== undefined && !isCalendarDate(dueBy)) {
      return { summary: "Give due_by as a real calendar date in YYYY-MM-DD format.", repos, results: [], total: 0, truncated: false };
    }
    if (topic !== undefined && topicError(topic)) {
      return { summary: topicError(topic)!, repos, results: [], total: 0, truncated: false };
    }
    const normalizedTopic = topic === undefined ? undefined : normalizeTopic(topic);
    const entries = this.notesIn(repo).filter(({ path }) => path.startsWith("notes/"))
      .map(({ path, content }) => savedEntry(status.repo, path, content))
      .filter((note) => (kind === undefined || note.kind === kind) && (includeDone || note.status !== "done") &&
        (normalizedTopic === undefined || note.topic === normalizedTopic) && (dueBy === undefined || (note.due !== null && note.due <= dueBy)));
    // Upcoming first, then undated, then past, so overdue notes cannot push today's past the limit.
    const today = localTime(this.saveClock!, this.now()).date;
    const group = (due: string | null) => due === null ? 1 : due >= today ? 0 : 2;
    entries.sort((a, b) => group(a.due) - group(b.due) ||
      (group(a.due) === 2 ? compare(b.due!, a.due!) : compare(a.due ?? "", b.due ?? "")) ||
      compare(b.created ?? "", a.created ?? "") || compare(b.path, a.path));
    const total = entries.length;
    const results = entries.slice(0, 50);
    const summary = [`${total} matching saved notes.`, ...(total > 50 ? ["Showing the first 50."] : []),
      ...(status.state !== "fresh" ? [`${status.repo}: ${status.detail}`] : [])].join(" ");
    return { summary, repos, results, total, truncated: total > 50 };
  }

  async read(repoName: string, path: string, part = 1): Promise<z.infer<typeof noteReadShape>> {
    // People say "Tech Dev" for Tech-Dev, so accept a loose match when it fits only one repo.
    const loose = (name: string) => name.toLowerCase().replace(/[\s._-]+/g, "");
    const close = this.repos.filter((repo) => loose(shortName(repo.fullName)) === loose(repoName));
    const repo = this.repos.find((repo) => shortName(repo.fullName).toLowerCase() === repoName.toLowerCase()) ??
      (close.length === 1 ? close[0] : undefined);
    if (!repo) {
      return { summary: `There is no repo with that name. Use one of these: ${this.repoNames.join(", ")}.`, repo: null, note: null };
    }
    await this.refresh(repo);
    const status = this.status(repo);
    if (!repo.snapshot && !repo.pending.size) return { summary: status.detail, repo: status, note: null };
    const matches = this.notesIn(repo).filter((file) => file.path.toLowerCase() === path.toLowerCase());
    const file = matches.find((file) => file.path === path) ?? (matches.length === 1 ? matches[0] : undefined);
    if (!file) return { summary: NOT_FOUND, repo: status, note: null };
    const content = file.content;
    const parts = splitParts(content);
    if (!Number.isInteger(part) || part < 1 || part > parts.length) {
      return { summary: `This note has ${parts.length} parts. Choose a part from 1 to ${parts.length}.`, repo: status, note: null };
    }
    const note = { repo: status.repo, path: file.path, title: headingsIn(content.split(/\r?\n/))[0] ?? fileName(file.path),
      content: parts[part - 1]!, part, totalParts: parts.length };
    return { summary: `Part ${part} of ${parts.length}. ${status.detail}`, repo: status, note };
  }
}
