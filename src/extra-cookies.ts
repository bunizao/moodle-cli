export interface ExtraCookie {
  name: string;
  value: string;
}

let configuredCookies: ExtraCookie[] = [];
let capturedCookies: ExtraCookie[] = [];

// Cookies set by common bot-protection and captcha layers. The browser that
// signed in already passed their challenge, so reusing the cookies lets the
// CLI's own requests through the same gate.
const CHALLENGE_COOKIE_PATTERNS: readonly RegExp[] = [
  /^aws-waf-token$/iu, // AWS WAF
  /^cf_clearance$/iu, // Cloudflare
  /^__(?:cf_bm|cfruid)$/iu,
  /^cf_chl_[a-z0-9_]+$/iu,
  /^_abck$/iu, // Akamai Bot Manager
  /^ak_bmsc$/iu,
  /^bm_(?:sz|sv)$/iu,
  /^_px\d+$/iu, // PerimeterX / HUMAN
  /^(?:_pxvid|pxhd)$/iu,
  /^datadome$/iu, // DataDome
  /^_GRECAPTCHA$/iu, // reCAPTCHA
  /^hmt_id$/iu, // hCaptcha
  /^incap_ses_\w+$/iu, // Imperva / Incapsula
  /^visid_incap_\w+$/iu,
];

export function isCaptchaCookieName(name: string): boolean {
  return CHALLENGE_COOKIE_PATTERNS.some((pattern) => pattern.test(name));
}

export function setExtraCookies(cookies: readonly ExtraCookie[]): void {
  configuredCookies = cookies.filter((cookie) => cookie.name && cookie.value);
}

export function setCapturedCookies(cookies: readonly ExtraCookie[]): void {
  const unique = new Map<string, ExtraCookie>();
  for (const cookie of cookies) {
    if (cookie.name && cookie.value && isCaptchaCookieName(cookie.name)) {
      unique.set(cookie.name, { name: cookie.name, value: cookie.value });
    }
  }
  capturedCookies = [...unique.values()];
}

export function capturedExtraCookies(): ExtraCookie[] {
  return capturedCookies.map((cookie) => ({ ...cookie }));
}

export function extraCookiePairs(): ExtraCookie[] {
  const byName = new Map<string, ExtraCookie>();
  for (const cookie of capturedCookies) byName.set(cookie.name, cookie);
  // An explicitly configured value wins over one auto-captured from a browser.
  for (const cookie of configuredCookies) byName.set(cookie.name, cookie);
  return [...byName.values()];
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
