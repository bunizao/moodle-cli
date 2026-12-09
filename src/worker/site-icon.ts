// Copied from @bunizao/cli-kit/site-icon (0.9.0). Import it from there once this repo is on cli-kit 0.9.
// Finds a website's own icon and returns it as a data: URI, so a page with a strict
// CSP (img-src data:) can show the service it signs in to without loading anything
// from that site. Runtime-neutral: it needs only fetch.

export interface SiteIconOptions {
  /** Defaults to the global fetch. */
  readonly fetch?: typeof fetch;
  /** Per request; defaults to 3 seconds. */
  readonly timeoutMs?: number;
}

const MAX_HTML_BYTES = 512 * 1024;
const MAX_ICON_BYTES = 128 * 1024;
const FAILURE_TTL_MS = 5 * 60 * 1000;
const PROBE_CONCURRENCY = 4;
const DECODER = new TextDecoder();

const cache = new Map<string, { icon: Promise<string | undefined>; at: number }>();

/**
 * The site's icon as a data: URI, or undefined when it has none worth showing.
 * Prefers an SVG icon, then the largest declared one, then /favicon.ico. Results
 * are cached for the life of the isolate; failures are retried after 5 minutes.
 */
export function siteIcon(site: string | URL, options: SiteIconOptions = {}): Promise<string | undefined> {
  const origin = new URL(site).origin;
  const hit = cache.get(origin);
  if (hit) return hit.icon.then((icon) => icon ?? retry(origin, hit.at, options));
  return load(origin, options);
}

function retry(origin: string, at: number, options: SiteIconOptions): Promise<string | undefined> {
  return Date.now() - at < FAILURE_TTL_MS ? Promise.resolve(undefined) : load(origin, options);
}

function load(origin: string, options: SiteIconOptions): Promise<string | undefined> {
  const icon = findIcon(origin, options).catch(() => undefined);
  cache.set(origin, { icon, at: Date.now() });
  return icon;
}

async function findIcon(origin: string, options: SiteIconOptions): Promise<string | undefined> {
  const timeoutMs = options.timeoutMs ?? 3000;
  const get = (url: string, signal?: AbortSignal) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combined = signal
      ? (typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeoutSignal]) : signal)
      : timeoutSignal;
    return (options.fetch ?? fetch)(url, { redirect: "follow", signal: combined });
  };
  const page = await get(`${origin}/`).catch(() => undefined);
  const base = page?.url || `${origin}/`;
  // A home page that redirects to a single sign-on host shows that host's icon, not the site's.
  const own = Boolean(page?.ok && new URL(base).origin === origin);
  if (!own) {
    await page?.body?.cancel().catch(() => undefined);
  }
  const html = own && page ? await readCapped(page, MAX_HTML_BYTES).catch(() => undefined) : undefined;
  const uniqueCandidates = [...new Set([...(html ? iconLinks(DECODER.decode(html), base) : []), `${origin}/favicon.ico`])];
  // Probe up to 4 candidates at a time while preserving priority order (SVG > largest > favicon.ico),
  // aborting lower-priority probes as soon as a higher-priority winner is guaranteed.
  for (let start = 0; start < uniqueCandidates.length; start += PROBE_CONCURRENCY) {
    const batch = uniqueCandidates.slice(start, start + PROBE_CONCURRENCY);
    const winner = await probeBatchByPriority(batch, get);
    if (winner) return winner;
  }
  return undefined;
}

function probeBatchByPriority(
  batch: readonly string[],
  get: (url: string, signal?: AbortSignal) => Promise<Response>,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const controllers = batch.map(() => new AbortController());
    const results = new Array<string | undefined>(batch.length);
    const settled = new Array<boolean>(batch.length).fill(false);
    let finished = false;

    const tryResolve = () => {
      if (finished) return;
      for (let i = 0; i < batch.length; i += 1) {
        if (!settled[i]) return;
        if (results[i] !== undefined) {
          finished = true;
          for (let j = i + 1; j < controllers.length; j += 1) {
            controllers[j]!.abort();
          }
          resolve(results[i]);
          return;
        }
      }
      finished = true;
      resolve(undefined);
    };

    batch.forEach((url, index) => {
      void (async () => {
        try {
          const response = await get(url, controllers[index]!.signal).catch(() => undefined);
          if (!response?.ok) {
            await response?.body?.cancel().catch(() => undefined);
            return undefined;
          }
          const bytes = await readCapped(response, MAX_ICON_BYTES).catch(() => undefined);
          const type = bytes && sniff(bytes);
          return type ? `data:${type};base64,${base64(bytes)}` : undefined;
        } catch {
          return undefined;
        }
      })().then((icon) => {
        results[index] = icon;
        settled[index] = true;
        tryResolve();
      });
    });
  });
}

/** `<link rel="…icon…">` hrefs, best first. */
export function iconLinks(html: string, base: string): string[] {
  const links: Array<{ href: string; score: number }> = [];
  for (const [tag] of html.matchAll(/<link\b[^>]*>/giu)) {
    const rel = attribute(tag, "rel")?.toLowerCase().split(/\s+/u) ?? [];
    const href = attribute(tag, "href");
    // mask-icon is a single-colour stencil, not the logo people know.
    if (!href || rel.includes("mask-icon") || !rel.some((word) => word === "icon" || word === "apple-touch-icon")) continue;
    let url: string;
    try {
      url = new URL(href, base).href;
    } catch {
      continue;
    }
    if (!url.startsWith("https:") && !url.startsWith("http:")) continue;
    const svg = attribute(tag, "type") === "image/svg+xml" || /\.svg(?:[?#]|$)/iu.test(href);
    const size = rel.includes("apple-touch-icon") ? 180 : Math.max(0, ...(attribute(tag, "sizes")?.match(/\d+/gu) ?? []).map(Number));
    links.push({ href: url, score: svg ? 10_000 : size });
  }
  return links.sort((a, b) => b.score - a.score).map((link) => link.href);
}

function attribute(tag: string, name: string): string | undefined {
  const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "iu"));
  const value = match?.[1] ?? match?.[2] ?? match?.[3];
  return value?.replaceAll("&amp;", "&");
}

/** Image type from the bytes themselves; servers often send no or the wrong content-type. */
function sniff(bytes: Uint8Array): string | undefined {
  const starts = (...prefix: number[]) => prefix.every((byte, index) => bytes[index] === byte);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0x00, 0x00, 0x01, 0x00)) return "image/x-icon";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x52, 0x49, 0x46, 0x46) && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") return "image/webp";
  const head = DECODER.decode(bytes.subarray(0, 512)).trimStart();
  if (/^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/iu.test(head)) return "image/svg+xml";
  return undefined;
}

async function readCapped(response: Response, limit: number): Promise<Uint8Array | undefined> {
  if (Number(response.headers.get("content-length") ?? 0) > limit) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    return bytes.byteLength > limit ? undefined : bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

type NodeBufferCtor = {
  from(buffer: ArrayBufferLike, byteOffset: number, length: number): { toString(encoding: "base64"): string };
};

function base64(bytes: Uint8Array): string {
  const NodeBuffer = (globalThis as { Buffer?: NodeBufferCtor }).Buffer;
  if (NodeBuffer) {
    return NodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}
