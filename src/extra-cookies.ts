import { sameSiteRoot } from "./site-root.js";

export interface ExtraCookie {
  name: string;
  value: string;
}

// AWS WAF's challenge cookie is the only protection confirmed to accept the
// browser-issued token from CLI requests. Vendor cookies tied to the browser
// that earned them (such as Cloudflare's cf_clearance) are intentionally not
// captured automatically; users can still supply them explicitly in config.
export function isCaptchaCookieName(name: string): boolean {
  return /^aws-waf-token$/iu.test(name);
}

/** Configured cookies win over auto-captured ones with the same name. */
export function mergeExtraCookies(
  configured: readonly ExtraCookie[] | undefined,
  captured: readonly ExtraCookie[] | undefined,
): ExtraCookie[] {
  const merged = new Map<string, ExtraCookie>();
  for (const cookie of configured ?? []) {
    if (cookie.name && cookie.value) merged.set(cookie.name, { name: cookie.name, value: cookie.value });
  }
  for (const cookie of captured ?? []) {
    if (cookie.name && cookie.value && !merged.has(cookie.name)) {
      merged.set(cookie.name, { name: cookie.name, value: cookie.value });
    }
  }
  return [...merged.values()];
}

export function captureExtraCookies(cookies: readonly ExtraCookie[]): ExtraCookie[] {
  const unique = new Map<string, ExtraCookie>();
  for (const cookie of cookies) {
    if (cookie.name && cookie.value && isCaptchaCookieName(cookie.name)) {
      unique.set(cookie.name, { name: cookie.name, value: cookie.value });
    }
  }
  return [...unique.values()];
}

/**
 * Read cookies configured for `baseUrl` from a site-keyed map:
 * `{ "https://site.example.edu": { name: "value" } }` or a `"name=value; ..."` string.
 * Config cookies never apply to a different site after `moodle auth site` changes it.
 */
export function parseSiteCookies(value: unknown, baseUrl: string): ExtraCookie[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  for (const [site, cookies] of Object.entries(value as Record<string, unknown>)) {
    if (sameSiteRoot(site, baseUrl)) return parseExtraCookies(cookies);
  }
  return [];
}

export function parseExtraCookies(value: unknown): ExtraCookie[] {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => typeof v === "string" && v.length > 0)
      .map(([name, v]) => ({ name, value: String(v) }));
  }
  if (typeof value === "string") {
    return value
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const index = part.indexOf("=");
        return index > 0 ? { name: part.slice(0, index).trim(), value: part.slice(index + 1).trim() } : null;
      })
      .filter((pair): pair is ExtraCookie => pair !== null);
  }
  return [];
}

export function parseCaptchaCookies(text: string): ExtraCookie[] {
  const found: ExtraCookie[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/(?:^|[;\s'"])([A-Za-z0-9_.-]+)=([^;\s'"\\]+)/gu)) {
    const [, name, value] = match;
    if (!name || !value || seen.has(name) || !isCaptchaCookieName(name)) continue;
    seen.add(name);
    found.push({ name, value });
  }
  return found;
}
