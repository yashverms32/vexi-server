import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";

// Cloudflare signs you in before a request reaches Vexi, then attaches a signed
// note saying who you are. Vexi checks that note itself, so a mistake in the
// Cloudflare settings is not enough to let a stranger in.

export interface AccessConfig {
  /** The public name, for example vexi.example.org. */
  publicHost: string;
  /** Your Cloudflare team name, for example example.cloudflareaccess.com. */
  teamDomain: string;
  /** The Application Audience tag. It ties a note to Vexi, not another app of yours. */
  audience: string;
  /** The only people allowed in. */
  emails: string[];
}

export type AccessCheck = (note: string | undefined) => Promise<boolean>;

export function createAccessCheck(
  config: AccessConfig,
  /** Tests pass their own keys. Normally these are Cloudflare's published ones. */
  keys: JWTVerifyGetKey = createRemoteJWKSet(new URL(`https://${config.teamDomain}/cdn-cgi/access/certs`)),
): AccessCheck {
  const allowed = new Set(config.emails.map((email) => email.toLowerCase()));
  return async (note) => {
    if (!note) return false;
    try {
      const { payload } = await jwtVerify(note, keys, {
        issuer: `https://${config.teamDomain}`,
        audience: config.audience,
        algorithms: ["RS256"],
        requiredClaims: ["exp", "email"],
      });
      return typeof payload.email === "string" && allowed.has(payload.email.toLowerCase());
    } catch {
      // Forged, expired, meant for another app, or Cloudflare's keys can't be fetched: refuse.
      return false;
    }
  };
}

/** Reads the settings. Returns null when none are set, so the public port stays closed. */
export function accessConfigFromEnv(env: NodeJS.ProcessEnv): AccessConfig | null {
  const publicHost = env.PUBLIC_HOST?.trim() ?? "";
  const teamDomain = env.ACCESS_TEAM_DOMAIN?.trim() ?? "";
  const audience = env.ACCESS_AUD?.trim() ?? "";
  const emails = (env.ACCESS_EMAILS ?? "").split(",").map((email) => email.trim()).filter(Boolean);

  const filled = [publicHost, teamDomain, audience, emails.length].filter(Boolean).length;
  if (filled === 0) return null;
  if (filled < 4) {
    throw new Error("Set all of PUBLIC_HOST, ACCESS_TEAM_DOMAIN, ACCESS_AUD and ACCESS_EMAILS, or none of them.");
  }
  if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(teamDomain)) {
    throw new Error("ACCESS_TEAM_DOMAIN must look like yourteam.cloudflareaccess.com, without https://.");
  }
  return { publicHost, teamDomain, audience, emails };
}
