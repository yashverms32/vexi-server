import type { Service } from "./config.js";

// up:      answered the way a healthy service should
// problem: answered, but with an error or an unexpected reply
// down:    no answer at all (timeout, refused connection, DNS failure)
export type State = "up" | "problem" | "down";

export interface ServiceResult {
  name: string;
  state: State;
  responseMs: number | null;
  detail: string;
}

export interface ServicesStatus {
  checkedAt: string;
  summary: string;
  services: ServiceResult[];
}

export interface CheckOptions {
  timeoutMs?: number;
  /** Tests pass a fake here, so they never touch real services. */
  fetchFn?: typeof fetch;
}

function readPath(body: unknown, path: string): unknown {
  for (const key of path.split(".")) {
    if (typeof body !== "object" || body === null || !Object.hasOwn(body, key)) return undefined;
    body = (body as Record<string, unknown>)[key];
  }
  return body;
}

async function checkService(
  service: Service,
  { timeoutMs = 8000, fetchFn = fetch }: CheckOptions,
): Promise<ServiceResult> {
  const started = performance.now();
  const result = (state: State, detail: string, answered = true): ServiceResult => ({
    name: service.name,
    state,
    responseMs: answered ? Math.round(performance.now() - started) : null,
    detail,
  });

  let response: Response;
  try {
    response = await fetchFn(service.url, {
      // Report a redirect instead of following it to the login page.
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return result("down", timedOut ? `no answer within ${timeoutMs / 1000} seconds` : "could not connect", false);
  }

  if (response.status !== service.expectStatus) {
    await response.body?.cancel().catch(() => {});
    return result("problem", `answered with HTTP ${response.status}, expected ${service.expectStatus}`);
  }

  if (service.expectJson) {
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return result("problem", "answered, but the reply was not readable JSON");
    }
    // Never return text copied from the body: a hacked service could use it to give Claude instructions.
    for (const [path, expected] of Object.entries(service.expectJson)) {
      if (readPath(body, path) !== expected) return result("problem", `unexpected JSON value at ${path}`);
    }
    return result("up", "healthy");
  }

  await response.body?.cancel().catch(() => {});
  return result(
    "up",
    service.behindLogin ? "the login in front of it answers; the app behind it was not checked" : "healthy",
  );
}

function summarize(results: ServiceResult[], name: string): string {
  const names = (state: State) => results.filter((r) => r.state === state).map((r) => r.name);
  const down = names("down");
  const problem = names("problem");

  if (results.length === 0) return "No services are set up to check.";
  if (down.length === results.length) {
    return `Nothing answered. Either ${name} is unreachable or Vexi's own internet connection is down.`;
  }
  if (down.length + problem.length === 0) return `All services answered normally (${results.length} checked).`;

  const parts = [`${names("up").length} of ${results.length} services answered normally.`];
  if (down.length) parts.push(`Down: ${down.join(", ")}.`);
  if (problem.length) parts.push(`Having problems: ${problem.join(", ")}.`);
  return parts.join(" ");
}

/** Checks every service at the same time, so one slow service doesn't hold up the rest. */
export async function getServicesStatus(services: Service[], options: CheckOptions = {}, name = "the server"): Promise<ServicesStatus> {
  const results = await Promise.all(services.map((service) => checkService(service, options)));
  return { checkedAt: new Date().toISOString(), summary: summarize(results, name), services: results };
}
