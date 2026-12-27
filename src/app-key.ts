import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

// The voice app runs beside Vexi on the home server and can't do a Cloudflare sign-in, so it sends a
// long random key instead. Vexi stores only the key's SHA-256 hash: reading Vexi's settings
// is not enough to sign in as the app.

/** The name other containers use for Vexi. It only exists inside Docker. */
export const APP_HOST = "vexi-public";

export type AppKeyCheck = (headers: IncomingHttpHeaders) => boolean;

export const isAppHost = (host: string | undefined) => /^vexi-public(?::\d{1,5})?$/i.test(host ?? "");

export function createAppKeyCheck(sha256: string): AppKeyCheck {
  if (!/^[a-f0-9]{64}$/i.test(sha256)) throw new Error("APP_KEY_SHA256 must be the 64-character SHA-256 hash of the app's key, not the key itself.");
  const expected = Buffer.from(sha256, "hex");
  return (headers) => {
    // Cloudflare adds cf- headers to everything from the tunnel, and browsers add an Origin.
    // The app sends neither, so the key can't be used from the internet or a web page.
    if (headers.origin !== undefined || Object.keys(headers).some((name) => name.startsWith("cf-"))) return false;
    const key = headers.authorization?.match(/^Bearer ([\x21-\x7e]{32,256})$/)?.[1];
    // Both sides are 32 bytes, and the comparison takes the same time however much matches.
    return key !== undefined && timingSafeEqual(createHash("sha256").update(key).digest(), expected);
  };
}

/** Returns null when it isn't set, and then the app can't connect at all. */
export function appKeyFromEnv(env: NodeJS.ProcessEnv): AppKeyCheck | null {
  const sha256 = env.APP_KEY_SHA256?.trim();
  return sha256 ? createAppKeyCheck(sha256) : null;
}
