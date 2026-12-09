import { HTMLElement, parse } from "node-html-parser";

export interface StructuredHtmlContent {
  text: string;
  image_urls: string[];
  links: Array<{ text: string; url: string }>;
  tables: Array<{ headers: string[]; rows: string[][] }>;
}

const BLOCK_TAGS = new Set([
  "P", "DIV", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "PRE", "TR",
]);

const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG"]);
const INLINE_DATA_IMAGE_RE = /^data:(?:image\/|[^,]*;base64,)/iu;
const INLINE_DATA_IMAGE_IN_TEXT_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/giu;
const ZERO_WIDTH_RE = /[\u200B\uFEFF\u00AD]/gu;
const HTML_ENTITY_RE = /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));/giu;
const INLINE_IMAGE_PLACEHOLDER = "[inline image omitted]";

const NAMED_ENTITIES = new Map<string, string>([
  ["nbsp", " "],
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["ndash", "\u2013"],
  ["mdash", "\u2014"],
  ["hellip", "\u2026"],
  ["lsquo", "\u2018"],
  ["rsquo", "\u2019"],
  ["ldquo", "\u201C"],
  ["rdquo", "\u201D"],
  ["bull", "\u2022"],
  ["middot", "\u00B7"],
  ["copy", "\u00A9"],
  ["reg", "\u00AE"],
  ["trade", "\u2122"],
  ["times", "\u00D7"],
  ["divide", "\u00F7"],
  ["minus", "\u2212"],
  ["plusmn", "\u00B1"],
  ["larr", "\u2190"],
  ["rarr", "\u2192"],
  ["uarr", "\u2191"],
  ["darr", "\u2193"],
  ["harr", "\u2194"],
  ["shy", ""],
  ["zwsp", ""],
  ["zwnj", "\u200C"],
  ["zwj", "\u200D"],
]);

function normalizeLines(raw: string, decode = true): string {
  const clean = decode ? cleanText : cleanDecodedText;
  if (!raw.includes("\n")) return clean(raw);
  return raw
    .split(/\r?\n/)
    .map((line) => clean(line))
    .filter(Boolean)
    .join("\n");
}

function collectCellText(node: HTMLElement, baseUrl: string, parts: string[]): void {
  for (const child of node.childNodes) {
    if (child.nodeType === 3) {
      parts.push(child.text);
      continue;
    }
    if (child.nodeType !== 1) continue;
    const el = child as HTMLElement;
    const tag = el.tagName;
    if (SKIP_TAGS.has(tag)) continue;
    if (tag === "BR") {
      parts.push("\n");
    } else if (tag === "IMG") {
      const src = (el.getAttribute("src") ?? "").trim();
      if (!src) {
        parts.push("[image]");
      } else if (INLINE_DATA_IMAGE_RE.test(src)) {
        const alt = (el.getAttribute("alt") ?? "").trim();
        parts.push(alt ? `[${alt}] ${INLINE_IMAGE_PLACEHOLDER}` : INLINE_IMAGE_PLACEHOLDER);
      } else {
        const absolute = resolveUrl(baseUrl, src);
        const label = (el.getAttribute("alt") ?? "").trim() || "image";
        parts.push(`[${label}] ${absolute}`);
      }
    } else {
      collectCellText(el, baseUrl, parts);
    }
  }
}

function cellText(cell: HTMLElement, baseUrl: string): string {
  const parts: string[] = [];
  collectCellText(cell, baseUrl, parts);
  return cleanDecodedText(parts.join(""));
}

export function htmlToStructuredContent(html: string, baseUrl: string): StructuredHtmlContent {
  if (!html) {
    return { text: "", image_urls: [], links: [], tables: [] };
  }

  // Plain-text fast path: skip DOM parsing entirely when there are no HTML tags.
  if (!html.includes("<")) {
    return { text: normalizeLines(html), image_urls: [], links: [], tables: [] };
  }

  const root = parse(html);
  const image_urls: string[] = [];
  const seenImages = new Set<string>();
  const links: Array<{ text: string; url: string }> = [];
  const seenLinks = new Set<string>();
  const tables: Array<{ headers: string[]; rows: string[][] }> = [];
  const parts: string[] = [];

  const pushImage = (value: string): void => {
    if (!seenImages.has(value)) {
      seenImages.add(value);
      image_urls.push(value);
    }
  };

  const walk = (node: HTMLElement): void => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        parts.push(child.text);
        continue;
      }
      if (child.nodeType !== 1) continue;
      const el = child as HTMLElement;
      const tag = el.tagName;
      if (SKIP_TAGS.has(tag)) continue;

      if (tag === "BR") {
        parts.push("\n");
        continue;
      }

      if (tag === "IMG") {
        const src = (el.getAttribute("src") ?? "").trim();
        if (!src) {
          parts.push("[image]");
          continue;
        }
        if (INLINE_DATA_IMAGE_RE.test(src)) {
          pushImage(INLINE_IMAGE_PLACEHOLDER);
          const alt = (el.getAttribute("alt") ?? "").trim();
          parts.push(alt ? `[${alt}] ${INLINE_IMAGE_PLACEHOLDER}` : INLINE_IMAGE_PLACEHOLDER);
          continue;
        }
        const absolute = resolveUrl(baseUrl, src);
        pushImage(absolute);
        const label = (el.getAttribute("alt") ?? "").trim() || "image";
        parts.push(`[${label}] ${absolute}`);
        continue;
      }

      if (tag === "TABLE") {
        const headers: string[] = [];
        const rows: string[][] = [];
        for (const row of el.querySelectorAll("tr")) {
          const headerCells = row.querySelectorAll("th");
          const dataCells = row.querySelectorAll("td");
          const cells = headerCells.length ? headerCells : dataCells;
          if (!cells.length) continue;
          const values = cells.map((cell) => cellText(cell, baseUrl));
          if (headerCells.length && !headers.length && !rows.length) {
            headers.push(...values);
          } else {
            rows.push(values);
          }
        }
        if (headers.length || rows.length) {
          tables.push({ headers, rows });
        }
      }

      const isBlock = BLOCK_TAGS.has(tag);
      if (isBlock) parts.push("\n");

      if (tag === "A") {
        const href = (el.getAttribute("href") ?? "").trim();
        if (href && !INLINE_DATA_IMAGE_RE.test(href)) {
          const start = parts.length;
          walk(el);
          const linkText = cleanDecodedText(parts.slice(start).join(""));
          const url = resolveUrl(baseUrl, href);
          const key = `${url}\0${linkText}`;
          if (!seenLinks.has(key)) {
            seenLinks.add(key);
            links.push({ text: linkText, url });
          }
        } else {
          walk(el);
        }
      } else {
        walk(el);
      }

      if (isBlock) parts.push("\n");
    }
  };

  walk(root);

  const text = normalizeLines(parts.join(""), false);
  return { text, image_urls, links, tables };
}

function cleanDecodedText(value: string | null | undefined): string {
  if (!value) return "";
  let text = value;
  if (text.includes("data:image/")) {
    text = text.replace(INLINE_DATA_IMAGE_IN_TEXT_RE, INLINE_IMAGE_PLACEHOLDER);
  }
  return text
    .replace(ZERO_WIDTH_RE, "")
    .replace(/\u00A0/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function cleanText(value: string | null | undefined): string {
  if (!value) return "";
  return cleanDecodedText(decodeHtml(value));
}

export function resolveUrl(baseUrl: string, href: string): string {
  if (!baseUrl) return href;
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return href;
  }
}

function decodeHtml(value: string): string {
  if (!value.includes("&")) return value;
  return value.replace(HTML_ENTITY_RE, (match, dec?: string, hex?: string, named?: string) => {
    if (dec !== undefined || hex !== undefined) {
      const cp = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex!, 16);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return "";
      }
      return String.fromCodePoint(cp);
    }
    const mapped = NAMED_ENTITIES.get(named!.toLowerCase());
    return mapped !== undefined ? mapped : match;
  });
}

export function filemanagerOptions(html: string, itemid: string): Record<string, unknown> | null {
  const pattern = /M\.form_filemanager\.init\(\s*Y\s*,\s*/gu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html))) {
    const json = balancedObject(html, match.index + match[0].length);
    if (!json) continue;
    try {
      const options = JSON.parse(json) as unknown;
      if (typeof options === "object" && options !== null && !Array.isArray(options) && String((options as Record<string, unknown>).itemid) === itemid) return options as Record<string, unknown>;
    } catch { /* Not JSON; keep scanning for the next initialiser. */ }
  }
  return null;
}

function balancedObject(text: string, start: number): string | null {
  if (text[start] !== "{") return null;
  let depth = 0;
  let quoted = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === "\\") index += 1;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{") depth += 1;
    else if (char === "}") { depth -= 1; if (depth === 0) return text.slice(start, index + 1); }
  }
  return null;
}
