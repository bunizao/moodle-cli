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

function normalizeLines(raw: string): string {
  if (!raw.includes("\n")) return cleanText(raw);
  return raw
    .split(/\r?\n/)
    .map((line) => cleanText(line))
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
    if (tag === "BR") {
      parts.push("\n");
    } else if (tag === "IMG") {
      const src = (el.getAttribute("src") ?? "").trim();
      if (!src) {
        parts.push("[image]");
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
  return cleanText(parts.join(""));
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
  const links: Array<{ text: string; url: string }> = [];
  const tables: Array<{ headers: string[]; rows: string[][] }> = [];
  const parts: string[] = [];

  const walk = (node: HTMLElement): void => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        parts.push(child.text);
        continue;
      }
      if (child.nodeType !== 1) continue;
      const el = child as HTMLElement;
      const tag = el.tagName;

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
        const absolute = resolveUrl(baseUrl, src);
        image_urls.push(absolute);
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
        if (href) {
          const start = parts.length;
          walk(el);
          links.push({ text: cleanText(parts.slice(start).join("")), url: resolveUrl(baseUrl, href) });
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

  const text = normalizeLines(parts.join(""));
  return { text, image_urls, links, tables };
}

export function cleanText(value: string | null | undefined): string {
  if (!value) return "";
  return decodeHtml(value).replace(/\s+/g, " ").trim();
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
  return value
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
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
