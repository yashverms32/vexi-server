import { z } from "zod";

export interface DispatchConfig {
  url: string;
  token: string;
}

export function validateDispatch(config: DispatchConfig): void {
  if (config.url.match(/^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/trig_[a-zA-Z0-9]+\/fire$/)?.[0] !== config.url || !config.token) {
    throw new Error("DISPATCH_URL must be an Anthropic routine fire URL, and DISPATCH_TOKEN must be set.");
  }
}

export function dispatchConfigFromEnv(env: NodeJS.ProcessEnv): DispatchConfig | undefined {
  const url = env.DISPATCH_URL?.trim();
  const token = env.DISPATCH_TOKEN?.trim();
  if (!url && !token) return undefined;
  if (!url || !token) throw new Error("Set both DISPATCH_URL and DISPATCH_TOKEN, or neither.");
  const config = { url, token };
  validateDispatch(config);
  return config;
}

export const instructionShape = z.object({ saved: z.boolean(), started: z.boolean(), summary: z.string(), path: z.string().nullable() });
const fireReply = z.object({ type: z.literal("routine_fire") });
const morning = "The instruction is saved and will be picked up by the morning check at 7:41.";

export function createDispatcher(config: DispatchConfig | undefined, { fetchFn = fetch, timeoutMs = 8000 } = {}) {
  if (config) validateDispatch(config);
  let date = "";
  let starts = 0;
  const deferred = (detail: string) => ({ started: false, summary: `${detail} ${morning}` });

  return async (today: string) => {
    if (!config) return deferred("Starting Claude is not configured.");
    if (date !== today) { date = today; starts = 0; }
    if (starts >= 20) return deferred("The daily limit of 20 starts has been reached.");
    const unclear = (detail: string) => deferred(`${detail} Claude may have started. Check before asking to start again.`);
    const signal = AbortSignal.timeout(timeoutMs);
    // Count possibly successful starts too, so a lost reply can't bypass the limit.
    starts++;
    let response: Response;
    try {
      response = await fetchFn(config.url, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.token}`, "anthropic-version": "2026-10-21", "Content-Type": "application/json" },
        // The routine reads its requests from Vexi, so no note content leaves for this endpoint.
        body: "{}", redirect: "manual", signal,
      });
    } catch (error) {
      return unclear(signal.aborted || (error instanceof Error && error.name === "TimeoutError")
        ? "Claude did not answer in time." : "Vexi could not connect to Claude.");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status >= 500) return unclear(`Claude answered with HTTP ${response.status}.`);
      starts--;
      return deferred(`Claude answered with HTTP ${response.status}.`);
    }
    const parsed = fireReply.safeParse(await response.json().catch(() => undefined));
    if (signal.aborted) return unclear("Claude did not answer in time.");
    if (!parsed.success) return unclear("Claude's reply was not in the expected form.");
    return { started: true, summary: "The instruction was saved and Claude was started." };
  };
}
