import { z } from "zod";

export interface GitHubRepo {
  fullName: string;
  token: string;
}

export interface GitHubOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export const shaShape = z.string().length(40).regex(/^[a-f\d]{40}$/i);
const treeReply = z.object({
  truncated: z.boolean(),
  tree: z.array(z.object({
    path: z.string(), type: z.string(), mode: z.string(),
    sha: shaShape, size: z.number().int().nonnegative().optional(),
  })),
});

/** Only messages Vexi wrote itself can reach Claude. */
export class NotesError extends Error {}

export class UncertainSaveError extends NotesError {
  constructor(message: string, updating = false) {
    super(`${message} ${updating ? "The note may or may not have been changed. Look at it again before trying again." : "The note may or may not have been saved. Search for it before trying again."}`);
  }
}

export async function ask<T>(repo: GitHubRepo, endpoint: string, shape: z.ZodType<T>,
  { fetchFn = fetch, timeoutMs = 8000 }: GitHubOptions, write?: { body: string; status: 200 | 201 }): Promise<T> {
  const signal = AbortSignal.timeout(timeoutMs);
  const writing = write !== undefined;
  const updating = write?.status === 200;
  const connectionError = (message: string) => writing ? new UncertainSaveError(message, updating) : new NotesError(message);
  const send = async () => fetchFn(`https://api.github.com/repos/${repo.fullName}/${endpoint}`, {
    method: writing ? "PUT" : "GET",
    headers: {
      Authorization: `Bearer ${repo.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "vexi",
      ...(writing ? { "Content-Type": "application/json" } : {}),
    },
    body: write?.body,
    // A redirect could send the key to another server.
    redirect: "manual",
    signal,
  });
  const timedOut = (error: unknown) => signal.aborted || (error instanceof Error && error.name === "TimeoutError");
  let response: Response;
  try {
    response = await send().catch((error: unknown) => {
      // Reading twice is harmless, so try a dropped connection once more within the same time limit.
      // A dropped write may have reached GitHub, so it is never repeated.
      if (writing || timedOut(error)) throw error;
      return send();
    });
  } catch (error) {
    throw connectionError(timedOut(error) ? "GitHub did not answer in time." : "Vexi could not connect to GitHub.");
  }
  if (response.status !== (write?.status ?? 200)) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) throw new NotesError("GitHub refused Vexi's key.");
    if (response.status === 404) throw new NotesError("GitHub could not find the repo or Vexi's key cannot see it.");
    const message = `GitHub answered with HTTP ${response.status}.`;
    if (writing && (response.status === 409 || response.status === 422)) {
      throw new NotesError(`${message} ${updating ? "The note was not changed. Look again and ask to retry." : "The note was not saved."}`);
    }
    if (writing && (response.status >= 500 || response.ok)) throw new UncertainSaveError(message, updating);
    throw new NotesError(message);
  }
  const parsed = shape.safeParse(await response.json().catch(() => undefined));
  if (signal.aborted) throw connectionError("GitHub did not answer in time.");
  if (!parsed.success) throw connectionError("GitHub's reply was not in the expected form.");
  return parsed.data;
}

export async function listFiles(repo: GitHubRepo, options: GitHubOptions) {
  const listing = await ask(repo, "git/trees/HEAD?recursive=1", treeReply, options);
  if (listing.truncated) throw new NotesError("GitHub returned an incomplete listing.");
  return listing.tree;
}

const blobReply = z.object({ encoding: z.literal("base64"), content: z.string() });
const unexpectedBlob = () => new NotesError("GitHub's blob reply was not in the expected form.");
export const MAX_FILE_BYTES = 200 * 1024;
export function isRegularMarkdown(file: z.infer<typeof treeReply>["tree"][number]): boolean {
  return file.type === "blob" && ["100644", "100755"].includes(file.mode) && /\.md$/i.test(file.path) &&
    file.size !== undefined && file.size <= MAX_FILE_BYTES;
}

export async function readBlob(repo: GitHubRepo, sha: string, size: number, options: GitHubOptions): Promise<string> {
  const reply = await ask(repo, `git/blobs/${sha}`, blobReply, options);
  const base64 = reply.content.replace(/\s/g, "");
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length !== size || bytes.toString("base64") !== base64) throw unexpectedBlob();
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw unexpectedBlob();
  }
}
