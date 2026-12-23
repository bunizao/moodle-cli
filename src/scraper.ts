import { labelKey, labelTexts, type SiteLabels } from "./site-labels.js";
import { HTMLElement, parse } from "node-html-parser";
import type {
  FeedbackCriterion,
  QuizAttempt,
  QuizAttemptReview,
  QuizQuestion,
  Activity,
  Assignment,
  CourseGrades,
  FileEntry,
  Folder,
  ForumDiscussion,
  ForumDiscussionRef,
  ForumPost,
  GradeItem,
  Link,
  Page,
  PageContext,
  Quiz,
  Resource,
  Section,
} from "./models.js";
import { cleanText, htmlToStructuredContent, resolveUrl } from "./html-utils.js";
import { parseGradeItem } from "./parsers.js";
import { isSiteUrl } from "./site-root.js";

export { parse as parseHtml } from "node-html-parser";

// Advances past a tag's closing `>`, respecting quoted attribute values so
// expressions like `title="a > b"` never terminate tag scanning early.
function findTagCloseGt(html: string, fromIndex: number, maxEnd: number): number {
  let quote = 0;
  for (let i = fromIndex; i < maxEnd; i++) {
    const c = html.charCodeAt(i);
    if (quote !== 0) {
      if (c === quote) quote = 0;
    } else if (c === 34 /* " */ || c === 39 /* ' */) {
      quote = c;
    } else if (c === 62 /* > */) {
      return i;
    }
  }
  return -1;
}

function matchesTagAt(html: string, pos: number, tagLower: string): boolean {
  const len = tagLower.length;
  if (pos + len > html.length) return false;
  for (let i = 0; i < len; i++) {
    const c = html.charCodeAt(pos + i);
    const t = tagLower.charCodeAt(i);
    if (c !== t && !(t >= 97 && t <= 122 && c === t - 32)) return false;
  }
  return true;
}

function findClosingTagEnd(html: string, fromIndex: number, tagLower: string, maxEnd: number): number {
  const tagLen = tagLower.length;
  let pos = fromIndex;
  while (pos < maxEnd) {
    const closeStart = html.indexOf("</", pos);
    if (closeStart < 0 || closeStart >= maxEnd) return -1;
    if (matchesTagAt(html, closeStart + 2, tagLower)) {
      const after = html.charCodeAt(closeStart + 2 + tagLen);
      if (after <= 32 || after === 62) {
        const gt = html.indexOf(">", closeStart + 2 + tagLen);
        return gt < 0 || gt >= maxEnd ? maxEnd : gt + 1;
      }
    }
    pos = closeStart + 2;
  }
  return -1;
}

// Extracts a balanced `<tagLower ...>...</tagLower>` block starting at `startIndex`
// without allocating a lowercased copy of `html` or touching bytes outside the block.
// Skips comments, quoted attribute values, and raw-text `<script>`/`<style>`/`<textarea>` bodies.
function extractBalancedTag(
  html: string,
  startIndex: number,
  tagLower: string,
  maxEnd = html.length,
): string | null {
  const openEnd = findTagCloseGt(html, startIndex + 1, maxEnd);
  if (openEnd < 0 || openEnd >= maxEnd) return null;
  if (html.charCodeAt(openEnd - 1) === 47 /* / */) return html.slice(startIndex, openEnd + 1);
  const tagLen = tagLower.length;
  const firstLower = tagLower.charCodeAt(0);
  const firstUpper = firstLower >= 97 && firstLower <= 122 ? firstLower - 32 : firstLower;
  let depth = 1;
  let pos = openEnd + 1;
  while (pos < maxEnd) {
    const lt = html.indexOf("<", pos);
    if (lt < 0 || lt >= maxEnd) return null;
    const next = html.charCodeAt(lt + 1);
    if (next === 33 /* ! */ && html.charCodeAt(lt + 2) === 45 && html.charCodeAt(lt + 3) === 45) {
      const endComment = html.indexOf("-->", lt + 4);
      if (endComment < 0 || endComment >= maxEnd) return null;
      pos = endComment + 3;
      continue;
    }
    if (next === 115 /* s */ || next === 83 /* S */) {
      if (matchesTagAt(html, lt + 1, "script")) {
        const after = html.charCodeAt(lt + 7);
        if (after <= 32 || after === 62 || after === 47) {
          const openScriptEnd = findTagCloseGt(html, lt + 7, maxEnd);
          if (openScriptEnd < 0) return null;
          if (html.charCodeAt(openScriptEnd - 1) === 47) {
            pos = openScriptEnd + 1;
            continue;
          }
          const end = findClosingTagEnd(html, openScriptEnd + 1, "script", maxEnd);
          if (end < 0) return null;
          pos = end;
          continue;
        }
      } else if (matchesTagAt(html, lt + 1, "style")) {
        const after = html.charCodeAt(lt + 6);
        if (after <= 32 || after === 62 || after === 47) {
          const openStyleEnd = findTagCloseGt(html, lt + 6, maxEnd);
          if (openStyleEnd < 0) return null;
          if (html.charCodeAt(openStyleEnd - 1) === 47) {
            pos = openStyleEnd + 1;
            continue;
          }
          const end = findClosingTagEnd(html, openStyleEnd + 1, "style", maxEnd);
          if (end < 0) return null;
          pos = end;
          continue;
        }
      }
    } else if (next === 116 /* t */ || next === 84 /* T */) {
      if (matchesTagAt(html, lt + 1, "textarea")) {
        const after = html.charCodeAt(lt + 9);
        if (after <= 32 || after === 62 || after === 47) {
          const openTaEnd = findTagCloseGt(html, lt + 9, maxEnd);
          if (openTaEnd < 0) return null;
          if (html.charCodeAt(openTaEnd - 1) === 47) {
            pos = openTaEnd + 1;
            continue;
          }
          const end = findClosingTagEnd(html, openTaEnd + 1, "textarea", maxEnd);
          if (end < 0) return null;
          pos = end;
          continue;
        }
      }
    }
    if (next === 47 /* / */) {
      const ch = html.charCodeAt(lt + 2);
      if ((ch === firstLower || ch === firstUpper) && matchesTagAt(html, lt + 2, tagLower)) {
        const after = html.charCodeAt(lt + 2 + tagLen);
        if (after <= 32 || after === 62) {
          const gt = html.indexOf(">", lt + 2 + tagLen);
          if (gt < 0 || gt >= maxEnd) return null;
          depth -= 1;
          if (depth === 0) return html.slice(startIndex, gt + 1);
          pos = gt + 1;
          continue;
        }
      }
    } else if (isAsciiLetter(next)) {
      // Always skip past any opening tag's quoted attributes (including prefix-matching custom
      // elements like `<div-widget data-content="</div>">`), and only increment depth when the
      // tag name matches `tagLower` at an exact tag-name boundary.
      const isSameTag = (next === firstLower || next === firstUpper)
        && matchesTagAt(html, lt + 1, tagLower)
        && isTagNameEnd(html.charCodeAt(lt + 1 + tagLen));
      const gt = findTagCloseGt(html, isSameTag ? lt + 1 + tagLen : lt + 1, maxEnd);
      if (gt < 0 || gt >= maxEnd) return null;
      if (isSameTag && html.charCodeAt(gt - 1) !== 47 /* / */) {
        depth += 1;
      }
      pos = gt + 1;
      continue;
    }
    pos = lt + 1;
  }
  return null;
}

function isTagNameEnd(code: number): boolean {
  return Number.isNaN(code) || code <= 32 || code === 62 /* > */ || code === 47 /* / */;
}

function stripScriptAndStyleBlocks(html: string): string {
  if (
    html.indexOf("<script") < 0
    && html.indexOf("<style") < 0
    && html.indexOf("<SCRIPT") < 0
    && html.indexOf("<STYLE") < 0
  ) {
    return html;
  }
  const len = html.length;
  let out = "";
  let copyFrom = 0;
  let pos = 0;
  while (pos < len) {
    const lt = html.indexOf("<", pos);
    if (lt < 0) break;
    const next = html.charCodeAt(lt + 1);
    if (next === 33 /* ! */ && html.charCodeAt(lt + 2) === 45 && html.charCodeAt(lt + 3) === 45) {
      const endComment = html.indexOf("-->", lt + 4);
      if (endComment < 0) break;
      pos = endComment + 3;
      continue;
    }
    if (next === 116 /* t */ || next === 84 /* T */) {
      if (matchesTagAt(html, lt + 1, "textarea") && isTagNameEnd(html.charCodeAt(lt + 9))) {
        const openTaEnd = findTagCloseGt(html, lt + 9, len);
        if (openTaEnd < 0) break;
        if (html.charCodeAt(openTaEnd - 1) === 47) {
          pos = openTaEnd + 1;
          continue;
        }
        const end = findClosingTagEnd(html, openTaEnd + 1, "textarea", len);
        if (end < 0) break;
        pos = end;
        continue;
      }
    }
    if (next === 115 /* s */ || next === 83 /* S */) {
      let tag: "script" | "style" | null = null;
      if (matchesTagAt(html, lt + 1, "script") && isTagNameEnd(html.charCodeAt(lt + 7))) {
        tag = "script";
      } else if (matchesTagAt(html, lt + 1, "style") && isTagNameEnd(html.charCodeAt(lt + 6))) {
        tag = "style";
      }
      if (tag) {
        const openEnd = findTagCloseGt(html, lt + 1 + tag.length, len);
        if (openEnd >= 0) {
          const end = html.charCodeAt(openEnd - 1) === 47
            ? openEnd + 1
            : findClosingTagEnd(html, openEnd + 1, tag, len);
          if (end >= 0) {
            out += html.slice(copyFrom, lt);
            copyFrom = end;
            pos = end;
            continue;
          }
        }
      }
    }
    if (isAsciiLetter(next)) {
      // Skip past opening tags' quoted attributes so `<div data-x="<script>">` never triggers stripping.
      const gt = findTagCloseGt(html, lt + 1, len);
      if (gt < 0) break;
      pos = gt + 1;
      continue;
    }
    pos = lt + 1;
  }
  return copyFrom === 0 ? html : out + html.slice(copyFrom);
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45 /* - */ || code === 58 /* : */;
}

// HTML5 attribute names span all non-whitespace characters except =, /, >, ", '.
function isAttrNameChar(code: number): boolean {
  return code > 32
    && code !== 61 /* = */
    && code !== 47 /* / */
    && code !== 62 /* > */
    && code !== 34 /* " */
    && code !== 39 /* ' */;
}

const ATTR_NAMED_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["sect", "§"],
]);

function decodeAttrEntities(value: string): string {
  if (!value.includes("&")) return value;
  return value.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/giu, (match, dec?: string, hex?: string, named?: string) => {
    if (dec !== undefined || hex !== undefined) {
      const cp = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex!, 16);
      return Number.isSafeInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    const mapped = ATTR_NAMED_ENTITIES.get(named!.toLowerCase());
    return mapped !== undefined ? mapped : match;
  });
}

// Parses a real HTML attribute value from `[fromIndex, tagGt)` respecting quoted values
// so `data-id="region-main"` or `data-tmpl='id="region-main"'` never spoof `id="region-main"`.
function getTagAttribute(html: string, fromIndex: number, tagGt: number, attrNameLower: string): string | null {
  const targetLen = attrNameLower.length;
  let i = fromIndex;
  while (i < tagGt) {
    while (i < tagGt && (html.charCodeAt(i) <= 32 || html.charCodeAt(i) === 47 /* / */)) i += 1;
    if (i >= tagGt) break;
    const nameStart = i;
    while (i < tagGt && isAttrNameChar(html.charCodeAt(i))) i += 1;
    const nameLen = i - nameStart;
    if (nameLen === 0) {
      i += 1;
      continue;
    }
    const nameMatches = nameLen === targetLen && matchesTagAt(html, nameStart, attrNameLower);
    while (i < tagGt && html.charCodeAt(i) <= 32) i += 1;
    let valStart = i;
    let valEnd = i;
    if (i < tagGt && html.charCodeAt(i) === 61 /* = */) {
      i += 1;
      while (i < tagGt && html.charCodeAt(i) <= 32) i += 1;
      if (i < tagGt) {
        const quote = html.charCodeAt(i);
        if (quote === 34 /* " */ || quote === 39 /* ' */) {
          i += 1;
          valStart = i;
          const closeQuote = html.indexOf(quote === 34 ? '"' : "'", i);
          if (closeQuote < 0 || closeQuote >= tagGt) return null;
          valEnd = closeQuote;
          i = closeQuote + 1;
        } else {
          valStart = i;
          while (i < tagGt && html.charCodeAt(i) > 32) i += 1;
          valEnd = i;
        }
      }
    }
    if (nameMatches) {
      return decodeAttrEntities(html.slice(valStart, valEnd));
    }
  }
  return null;
}

// Walks real HTML opening tags in `[0, limit)`, skipping comments (`<!--...-->`),
// declarations, `<script>`/`<style>`/`<textarea>` raw-text bodies, and quoted attributes.
// Returns `false` if malformed/unclosed markup makes scanning ambiguous.
function scanOpeningTags(
  html: string,
  limit: number,
  onTag: (tagLower: string, tagStart: number, nameEnd: number, tagGt: number) => boolean | void,
): boolean {
  let pos = 0;
  while (pos < limit) {
    const lt = html.indexOf("<", pos);
    if (lt < 0 || lt >= limit) return true;
    const next = html.charCodeAt(lt + 1);
    if (next === 33 /* ! */) {
      if (html.charCodeAt(lt + 2) === 45 && html.charCodeAt(lt + 3) === 45) {
        const endComment = html.indexOf("-->", lt + 4);
        if (endComment < 0 || endComment >= limit) return false;
        pos = endComment + 3;
        continue;
      }
      const gt = html.indexOf(">", lt + 2);
      if (gt < 0 || gt >= limit) return false;
      pos = gt + 1;
      continue;
    }
    if (next === 63 /* ? */ || next === 47 /* / */) {
      const gt = html.indexOf(">", lt + 2);
      if (gt < 0 || gt >= limit) return false;
      pos = gt + 1;
      continue;
    }
    if (!isAsciiLetter(next)) {
      pos = lt + 1;
      continue;
    }
    let nameEnd = lt + 2;
    while (nameEnd < limit && isTagNameChar(html.charCodeAt(nameEnd))) nameEnd += 1;
    const gt = findTagCloseGt(html, nameEnd, limit);
    if (gt < 0 || gt >= limit) return false;
    const tagLower = html.slice(lt + 1, nameEnd).toLowerCase();
    const selfClosing = html.charCodeAt(gt - 1) === 47 /* / */;
    if (tagLower === "script" || tagLower === "style" || tagLower === "textarea") {
      if (selfClosing) {
        pos = gt + 1;
        continue;
      }
      const closeEnd = findClosingTagEnd(html, gt + 1, tagLower, limit);
      if (closeEnd < 0 || closeEnd > limit) return false;
      pos = closeEnd;
      continue;
    }
    if (onTag(tagLower, lt, nameEnd, gt) === false) return true;
    pos = gt + 1;
  }
  return true;
}

function extractCourseIdFromMetadata(html: string, bodyClass?: string | null): number | null {
  let cls = bodyClass;
  if (cls === undefined) {
    const bodyState: { cls: string | null } = { cls: null };
    scanOpeningTags(html, html.length, (tagLower, _start, nameEnd, tagGt) => {
      if (tagLower === "body") {
        bodyState.cls = getTagAttribute(html, nameEnd, tagGt, "class") ?? "";
        return false;
      }
    });
    cls = bodyState.cls;
  }
  if (cls) {
    const courseMatch = /\bcourse-(\d+)\b/u.exec(cls);
    if (courseMatch) {
      const id = Number(courseMatch[1]);
      if (Number.isSafeInteger(id) && id > 0) return id;
    }
  }
  const cfgIdx = html.indexOf("M.cfg");
  if (cfgIdx >= 0) {
    const cfgSlice = html.slice(cfgIdx, Math.min(html.length, cfgIdx + 8192));
    const idMatch = /"courseId"\s*:\s*(\d+)/u.exec(cfgSlice);
    if (idMatch) {
      const id = Number(idMatch[1]);
      if (Number.isSafeInteger(id) && id > 0) return id;
    }
  }
  return null;
}

const MAIN_CONTAINER_TAGS = new Set(["div", "section", "main"]);
const HEADER_TAGS = new Set(["header", "div"]);
const SECONDARY_NAV_TAGS = new Set(["div", "nav"]);

/**
 * Slices a full Moodle Boost/Classic HTML page down to its `<title>`, `#page-header`
 * (breadcrumbs + `<h1>`), `.secondary-navigation`, course ID metadata, and
 * `#region-main` / `role="main"` content BEFORE running `node-html-parser`, discarding
 * 75–85% of chrome (navbar, course index drawer, blocks drawer, footer, and trailing
 * AMD script bundles). Walks real opening tags (skipping comments, `<script>`, `<style>`,
 * `<textarea>`, and quoted attributes) and falls back cleanly to full HTML whenever
 * standard Moodle markers are absent, ambiguous, or unbalanced.
 */
export function sliceMainRegion(html: string): string {
  if (html.length < 4096) return html;

  const mainState: {
    regionMain: { index: number; tag: string } | null;
    roleMain: { index: number; tag: string } | null;
  } = { regionMain: null, roleMain: null };
  const mainScanOk = scanOpeningTags(html, html.length, (tagLower, tagStart, nameEnd, tagGt) => {
    if (!MAIN_CONTAINER_TAGS.has(tagLower)) return;
    if (!mainState.regionMain && getTagAttribute(html, nameEnd, tagGt, "id") === "region-main") {
      mainState.regionMain = { index: tagStart, tag: tagLower };
      return false;
    }
    if (!mainState.roleMain && getTagAttribute(html, nameEnd, tagGt, "role") === "main") {
      mainState.roleMain = { index: tagStart, tag: tagLower };
    }
  });
  if (!mainScanOk) return html;
  const mainHit = mainState.regionMain ?? mainState.roleMain;
  if (!mainHit) return html;

  const mainStart = mainHit.index;
  const mainSlice = extractBalancedTag(html, mainStart, mainHit.tag);
  if (!mainSlice) return html;
  const openTagEnd = findTagCloseGt(mainSlice, 1, mainSlice.length);
  if (openTagEnd < 0 || mainSlice.charCodeAt(openTagEnd - 1) === 47 /* / */) return html;

  const headState: {
    title: { start: number; gt: number } | null;
    bodyClass: string | null;
    pageHeader: { index: number; tag: string } | null;
    navBreadcrumb: number | null;
    pageNavbar: number | null;
    h1: { start: number; gt: number } | null;
    secondaryNav: { index: number; tag: string } | null;
    courseLink: { start: number; gt: number } | null;
  } = {
    title: null,
    bodyClass: null,
    pageHeader: null,
    navBreadcrumb: null,
    pageNavbar: null,
    h1: null,
    secondaryNav: null,
    courseLink: null,
  };

  const headScanOk = scanOpeningTags(html, mainStart, (tagLower, tagStart, nameEnd, tagGt) => {
    if (tagLower === "title" && !headState.title) {
      headState.title = { start: tagStart, gt: tagGt };
    } else if (tagLower === "body" && headState.bodyClass === null) {
      headState.bodyClass = getTagAttribute(html, nameEnd, tagGt, "class") ?? "";
    } else if (tagLower === "h1" && !headState.h1) {
      headState.h1 = { start: tagStart, gt: tagGt };
    } else if (tagLower === "a" && !headState.courseLink) {
      const href = getTagAttribute(html, nameEnd, tagGt, "href");
      if (href && href.includes("/course/view.php?")) {
        headState.courseLink = { start: tagStart, gt: tagGt };
      }
    }
    if (!headState.pageHeader && HEADER_TAGS.has(tagLower) && getTagAttribute(html, nameEnd, tagGt, "id") === "page-header") {
      headState.pageHeader = { index: tagStart, tag: tagLower };
    }
    if (headState.navBreadcrumb === null && tagLower === "nav" && getTagAttribute(html, nameEnd, tagGt, "aria-label") === "Breadcrumb") {
      headState.navBreadcrumb = tagStart;
    }
    if (headState.pageNavbar === null && tagLower === "div" && getTagAttribute(html, nameEnd, tagGt, "id") === "page-navbar") {
      headState.pageNavbar = tagStart;
    }
    if (!headState.secondaryNav && SECONDARY_NAV_TAGS.has(tagLower)) {
      const cls = getTagAttribute(html, nameEnd, tagGt, "class");
      if (cls && hasClassToken(cls, "secondary-navigation")) {
        headState.secondaryNav = { index: tagStart, tag: tagLower };
      }
    }
  });
  if (!headScanOk) return html;

  let titleSlice = "";
  if (headState.title) {
    const end = findClosingTagEnd(html, headState.title.gt + 1, "title", mainStart);
    if (end >= 0) titleSlice = html.slice(headState.title.start, end);
  }

  let headerSlice = "";
  if (headState.pageHeader) {
    headerSlice = extractBalancedTag(html, headState.pageHeader.index, headState.pageHeader.tag, mainStart) ?? "";
  }
  if (!headerSlice) {
    let crumbPart = headState.navBreadcrumb !== null ? (extractBalancedTag(html, headState.navBreadcrumb, "nav", mainStart) ?? "") : "";
    if (!crumbPart && headState.pageNavbar !== null) {
      crumbPart = extractBalancedTag(html, headState.pageNavbar, "div", mainStart) ?? "";
    }
    let h1Part = "";
    if (headState.h1) {
      const end = findClosingTagEnd(html, headState.h1.gt + 1, "h1", mainStart);
      if (end >= 0) h1Part = html.slice(headState.h1.start, end);
    }
    headerSlice = crumbPart + h1Part;
  }

  let secondaryNavSlice = "";
  if (headState.secondaryNav && !headerSlice.includes("secondary-navigation") && !mainSlice.includes("secondary-navigation")) {
    secondaryNavSlice = extractBalancedTag(html, headState.secondaryNav.index, headState.secondaryNav.tag, mainStart) ?? "";
  }

  let courseLinkFallback = "";
  if (
    headState.courseLink
    && !headerSlice.includes("/course/view.php?")
    && !secondaryNavSlice.includes("/course/view.php?")
    && !mainSlice.includes("/course/view.php?")
  ) {
    const end = findClosingTagEnd(html, headState.courseLink.gt + 1, "a", mainStart);
    if (end >= 0) courseLinkFallback = html.slice(headState.courseLink.start, end);
  }

  let courseIdMeta = "";
  if (!courseLinkFallback && !headerSlice.includes("/course/view.php?") && !mainSlice.includes("/course/view.php?")) {
    const courseId = extractCourseIdFromMetadata(html, headState.bodyClass);
    if (courseId !== null) {
      courseIdMeta = `<meta name="moodle-course-id" content="${courseId}">`;
    }
  }

  return `${titleSlice}${courseIdMeta}${headerSlice}${secondaryNavSlice}${courseLinkFallback}${stripScriptAndStyleBlocks(mainSlice)}`;
}

export function parseMainHtml(html: string): HTMLElement {
  return parse(sliceMainRegion(html));
}

export interface MoodlePageError {
  message: string;
  code?: string;
}

// The parser keeps what is inside a noscript as text, tags included.
const UNWANTED_CELL_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT"]);
const UNWANTED_CELL_CLASSES = new Set(["action-menu", "dropdown", "hidden", "accesshide", "userinitials"]);
const BLOCK_BREAK_TAGS = new Set(["BR", "P", "DIV", "LI", "TR", "H1", "H2", "H3", "H4", "H5", "H6"]);
const UNWANTED_ERROR_CLASSES = new Set(["close", "errorcode", "stacktrace", "debuginfo", "backtrace"]);

function asRoot(input: string | HTMLElement): HTMLElement {
  return typeof input === "string" ? parse(input) : input;
}

function asMainRoot(input: string | HTMLElement): HTMLElement {
  return typeof input === "string" ? parseMainHtml(input) : input;
}

function hasAnyClass(el: HTMLElement, set: ReadonlySet<string>): boolean {
  const cls = el.rawAttrs ? el.getAttribute("class") : undefined;
  if (!cls) return false;
  let start = 0;
  for (let i = 0; i <= cls.length; i++) {
    const ch = i < cls.length ? cls.charCodeAt(i) : 32;
    if (ch <= 32) {
      if (i > start && set.has(cls.slice(start, i))) return true;
      start = i + 1;
    }
  }
  return false;
}

function isUnwantedCellElement(el: HTMLElement): boolean {
  return UNWANTED_CELL_TAGS.has(el.tagName) || hasAnyClass(el, UNWANTED_CELL_CLASSES);
}

function isUnwantedErrorElement(el: HTMLElement): boolean {
  const tag = el.tagName;
  if (tag === "BUTTON") return true;
  if (hasAnyClass(el, UNWANTED_ERROR_CLASSES)) return true;
  if (tag === "A") {
    if (hasAnyClass(el, ALERT_LINK_CLASSES)) return true;
    const href = el.getAttribute("href");
    if (href && href.includes("/error/")) return true;
  }
  return false;
}

const ALERT_LINK_CLASSES = new Set(["alert-link"]);

function collectFilteredText(
  node: HTMLElement,
  skip: (el: HTMLElement) => boolean,
  addBlockSpaces: boolean,
  parts: string[],
): void {
  for (const child of node.childNodes) {
    if (child.nodeType === 3) {
      parts.push(child.text);
      continue;
    }
    if (child.nodeType !== 1) continue;
    const el = child as HTMLElement;
    if (skip(el)) continue;
    if (el.tagName === "BR") {
      parts.push(" ");
      continue;
    }
    collectFilteredText(el, skip, addBlockSpaces, parts);
    if (addBlockSpaces && BLOCK_BREAK_TAGS.has(el.tagName)) {
      parts.push(" ");
    }
  }
}

export function parseMoodleErrorHtml(html: string | HTMLElement): MoodlePageError | null {
  const root = asRoot(html);
  const messageNode = first(root, [
    ".errormessage",
    ".alert-danger .alert-message",
    "[data-region='error-message']",
    ".alert-danger[role='alert']",
    ".alert-danger",
  ]);
  if (!messageNode) {
    return null;
  }

  const parts: string[] = [];
  collectFilteredText(messageNode, isUnwantedErrorElement, false, parts);
  const message = cleanText(parts.join(""));
  if (!message) {
    return null;
  }

  const errorCodeText = cleanNodeText(root.querySelector(".errorcode"));
  const errorCode = errorCodeText.match(/^error\s+code\s*:\s*([a-z][a-z0-9_]*)\s*$/iu)?.[1]
    ?? moodleDocsErrorCode(root);
  return { message, ...(errorCode ? { code: errorCode } : {}) };
}

/**
 * Moodle answers an activity the user can see but not open (restricted, hidden) by
 * redirecting to the course page with a notice, and every activity parser would read
 * that page as the activity. The page's context and body id both name what it is.
 * A page carrying neither (a frameset, a served HTML file) is not judged.
 */
export function isOtherMoodlePage(html: string, type: string, cmid: number): boolean {
  const instance = numberValue(parseMoodleConfig(html).contextInstanceId);
  if (instance && instance !== cmid) return true;
  // A course id can equal the cmid, so the body id still gets a say.
  const bodyMatch = /<body\b[^>]*\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu.exec(html);
  const pageId = bodyMatch ? (bodyMatch[1] ?? bodyMatch[2] ?? bodyMatch[3] ?? "") : "";
  return pageId.startsWith("page-") && pageId !== `page-mod-${type}-view`;
}

/** Why Moodle refused the activity: its availability conditions, or the hidden notice. */
export function parseUnavailableNotice(html: string | HTMLElement): string {
  const root = asRoot(html);
  const conditions = root.querySelector(".availabilityinfo-error");
  return conditions ? blockText(conditions) : parseMoodleErrorHtml(root)?.message ?? "";
}

export function parsePageContext(html: string, baseUrl: string): PageContext {
  const root = parse(html);
  const config = parseMoodleConfig(html);
  const sesskey = stringValue(config.sesskey).trim();
  const timezone = moodleTimezone(config.usertimezone || config.timezone);
  const userid = numberValue(config.userId) || numberValue(root.querySelector("[data-user-id]")?.getAttribute("data-user-id"));
  if (!sesskey || !userid) {
    throw new Error("Session appears invalid: could not load authenticated Moodle context");
  }
  return {
    sesskey,
    user_info: {
      userid,
      username: "",
      fullname: cleanNodeText(root.querySelector(".userfullname"))
        || root.querySelector(".usermenu .userinitials")?.getAttribute("title")
        || cleanNodeText(root.querySelector('.logininfo a[href*="/user/"]')),
      sitename: extractSitename(root),
      siteurl: baseUrl,
      ...(timezone ? { timezone } : {}),
      lang: stringValue(config.language) || root.querySelector("html")?.getAttribute("lang") || "",
    },
  };
}

// Moodle translates the continent in its display timezone ("Europa/London").
// Resolve a unique IANA city suffix before passing it to Intl.
function moodleTimezone(value: unknown): string | undefined {
  const name = stringValue(value);
  if (!name) return undefined;
  try { new Intl.DateTimeFormat("en", { timeZone: name }); return name; }
  catch {
    const slash = name.indexOf("/");
    if (slash < 0) return undefined;
    const suffix = name.slice(slash);
    const matches = Intl.supportedValuesOf("timeZone").filter(zone => zone.slice(zone.indexOf("/")) === suffix);
    return matches.length === 1 ? matches[0] : undefined;
  }
}

export function parseCourseContentsHtml(html: string | HTMLElement, baseUrl: string): Section[] {
  const root = asMainRoot(html);
  const sections: Section[] = [];
  for (const sectionElement of root.querySelectorAll('li[data-for="section"]')) {
    const sectionId = safeInt(sectionElement.getAttribute("data-id"));
    const sectionNumber = safeInt(sectionElement.getAttribute("data-number") ?? sectionElement.getAttribute("data-sectionnum"));
    const positionName = cleanNodeText(sectionElement.querySelector(".course-section-position-name"));
    const mainName = cleanNodeText(
      first(sectionElement, ["h1.sectionname", "h2.sectionname", "h3.sectionname", '[data-for="section_title"] a', '[data-for="section_title"]']),
    );
    const name =
      positionName && mainName && positionName !== mainName
        ? `${positionName} - ${mainName}`
        : mainName || positionName || `Section ${sectionNumber}`;
    const visible = !(sectionElement.getAttribute("class") ?? "").split(/\s+/).includes("hidden");
    const activities: Activity[] = [];
    const seenActivities = new Set<number>();
    for (const activityElement of sectionElement.querySelectorAll('li[data-for="cmitem"]')) {
      const id = safeInt(activityElement.getAttribute("data-id"));
      if (id && seenActivities.has(id)) {
        continue;
      }
      if (id) {
        seenActivities.add(id);
      }
      const classes = (activityElement.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
      const modname = classes.find((item) => item.startsWith("modtype_"))?.slice("modtype_".length) ?? "";
      const nameNode = first(activityElement, [".activityname .instancename", ".activityname", "a.aalink"]);
      // Screen-reader text ("File", "Folder") sits inside the name on the page.
      for (const hidden of nameNode?.querySelectorAll(".accesshide") ?? []) hidden.remove();
      const name = cleanNodeText(nameNode);
      if (!name) {
        continue;
      }
      const href = activityElement.querySelector(".activityname a, a.aalink, a[href]")?.getAttribute("href") ?? "";
      const availNode = activityElement.querySelector(".availabilityinfo");
      const completionNode = activityElement.querySelector('[data-action="toggle-manual-completion"]');
      activities.push({
        id,
        name,
        modname,
        url: href ? resolveUrl(baseUrl, href) : "",
        // An activity the account cannot open yet is listed without a link and with the
        // restriction beside it. Labels and subsections have no link either but can be read.
        // The contents service calls this uservisible.
        visible: !classes.some((item) => item === "hidden" || item === "stealth" || item === "dimmed")
          && (Boolean(href) || !availNode),
        ...(availNode && !href ? { available: false, availability_reason: blockText(availNode) } : {}),
        ...(completionNode ? { completion: completionNode.getAttribute("data-toggletype") === "manual:mark-done" ? 0 : 1 } : {}),
        description: cleanNodeText(first(activityElement, ["[data-region='activity-description']", ".contentafterlink", ".description"])),
      });
    }
    sections.push({
      id: sectionId,
      name,
      section: sectionNumber,
      visible,
      summary: cleanNodeText(first(sectionElement, [".summarytext", "[data-for='sectioninfo']"])),
      activities,
    });
  }
  return sections;
}

export function parseCourseSectionNumbers(html: string | HTMLElement, courseId: number): number[] {
  const sections: number[] = [];
  const seen = new Set<number>();
  const courseIdStr = String(courseId);
  const addFromHref = (rawHref: string) => {
    const href = rawHref.replace(/&amp;/gu, "&").replace(/§ion=/gu, "&section=");
    const url = parseMaybeUrl(href, "https://moodle.invalid");
    const id = url?.searchParams.get("id");
    const sectionValue = url?.searchParams.get("section");
    if (id === courseIdStr && sectionValue && /^\d+$/.test(sectionValue)) {
      const section = Number(sectionValue);
      if (!seen.has(section)) {
        seen.add(section);
        sections.push(section);
      }
    }
  };
  if (typeof html === "string") {
    const ok = scanOpeningTags(html, html.length, (tagLower, _tagStart, nameEnd, tagGt) => {
      if (tagLower !== "a") return;
      const href = getTagAttribute(html, nameEnd, tagGt, "href");
      if (href && href.includes("/course/view.php")) {
        addFromHref(href);
      }
    });
    if (!ok) {
      return parseCourseSectionNumbers(parse(html), courseId);
    }
    return sections;
  }
  for (const link of html.querySelectorAll('a[href*="/course/view.php"]')) {
    addFromHref(link.getAttribute("href") ?? "");
  }
  return sections;
}

export function parseCourseGradesUrl(html: string | HTMLElement, baseUrl: string): string {
  const root = asRoot(html);
  const link = first(root, [
    'li[data-key="grades"] a[href]',
    '.secondary-navigation a[href*="mode=grade"]',
    '.secondary-navigation a[href*="/grade/report/"]',
    'a[href*="mode=grade"], a[href*="/grade/report/"]',
  ]);
  const href = link?.getAttribute("href") ?? "";
  return href ? resolveUrl(baseUrl, href) : "";
}

export function parseCourseIdFromPageHtml(html: string | HTMLElement): number | null {
  if (typeof html === "string") {
    const state: { courseId: number | null; metaId: number | null; bodyClass: string | null } = {
      courseId: null,
      metaId: null,
      bodyClass: null,
    };
    const ok = scanOpeningTags(html, html.length, (tagLower, _tagStart, nameEnd, tagGt) => {
      if (tagLower === "a") {
        const href = getTagAttribute(html, nameEnd, tagGt, "href");
        if (href && href.includes("/course/view.php?")) {
          const courseId = numberQueryValue(href, "id");
          if (courseId !== null) {
            state.courseId = courseId;
            return false;
          }
        }
      } else if (tagLower === "meta" && state.metaId === null) {
        if (getTagAttribute(html, nameEnd, tagGt, "name") === "moodle-course-id") {
          const id = safeInt(getTagAttribute(html, nameEnd, tagGt, "content"));
          if (id > 0) state.metaId = id;
        }
      } else if (tagLower === "body" && state.bodyClass === null) {
        state.bodyClass = getTagAttribute(html, nameEnd, tagGt, "class");
      }
    });
    if (state.courseId !== null) return state.courseId;
    if (!ok) {
      return parseCourseIdFromPageHtml(parse(html));
    }
    if (state.metaId !== null) return state.metaId;
    return extractCourseIdFromMetadata(html, state.bodyClass);
  }
  for (const link of html.querySelectorAll('a[href*="/course/view.php?id="]')) {
    const courseId = numberQueryValue(link.getAttribute("href") ?? "", "id");
    if (courseId !== null) {
      return courseId;
    }
  }
  const metaId = safeInt(html.querySelector('meta[name="moodle-course-id"]')?.getAttribute("content"));
  if (metaId > 0) return metaId;
  const bodyClass = html.querySelector("body")?.getAttribute("class") ?? "";
  const bodyMatch = /\bcourse-(\d+)\b/u.exec(bodyClass);
  if (bodyMatch) {
    const id = Number(bodyMatch[1]);
    if (Number.isSafeInteger(id) && id > 0) return id;
  }
  return null;
}

export function hasCourseGradesHtml(html: string | HTMLElement): boolean {
  if (typeof html === "string" && !html.includes("user-grade")) return false;
  return asMainRoot(html).querySelector("table.user-grade") !== null;
}

export function parseCourseGradesHtml(html: string | HTMLElement, courseId: number, baseUrl: string): CourseGrades {
  const root = asMainRoot(html);
  const report: CourseGrades = {
    course_id: courseId,
    course_name: cleanNodeText(root.querySelector("h1")),
    learner_name: cleanNodeText(
      first(root, [
        ".grade-report-user .page-header-headings h2",
        ".page-header-headings h2",
        ".grade-report-user h2 a",
        "h2 a",
        "h2",
      ]),
    ),
    total_grade: "",
    total_range: "",
    total_percentage: "",
    items: [],
  };
  const table = root.querySelector("table.user-grade");
  if (!table) {
    return report;
  }
  for (const row of table.querySelectorAll("tr")) {
    let itemCell: HTMLElement | null = null;
    let gradeCell: HTMLElement | null = null;
    let rangeCell: HTMLElement | null = null;
    let percentageCell: HTMLElement | null = null;
    let weightCell: HTMLElement | null = null;
    let contributionCell: HTMLElement | null = null;
    let feedbackCell: HTMLElement | null = null;
    for (const child of row.childNodes) {
      if (child.nodeType !== 1) continue;
      const cell = child as HTMLElement;
      const cls = cell.rawAttrs ? cell.getAttribute("class") : undefined;
      if (!cls) continue;
      if (cls.includes("column-itemname")) itemCell = cell;
      if (cell.tagName === "TD") {
        if (cls.includes("column-grade")) gradeCell = cell;
        else if (cls.includes("column-range")) rangeCell = cell;
        else if (cls.includes("column-percentage")) percentageCell = cell;
        else if (cls.includes("column-weight")) weightCell = cell;
        else if (cls.includes("column-contributiontocoursetotal")) contributionCell = cell;
        else if (cls.includes("column-feedback")) feedbackCell = cell;
      }
    }
    const titleScope = itemCell ?? row;
    const rowTitleNode = titleScope.querySelector(".rowtitle");
    const title = cleanNodeText(rowTitleNode);
    if (!title || titleScope.classList.contains("toggle-category") || titleScope.querySelector(".toggle-category")) {
      continue;
    }
    if (
      titleScope.classList.contains("courseitem")
      || rowTitleNode?.classList.contains("courseitem")
      || titleScope.querySelector(".courseitem")
    ) {
      report.total_grade = cleanTableCell(gradeCell);
      report.total_range = cleanTableCell(rangeCell);
      report.total_percentage = cleanTableCell(percentageCell);
      continue;
    }
    const link = rowTitleNode?.querySelector("a.gradeitemheader, a") ?? null;
    const category = Boolean(
      titleScope.classList.contains("categoryitem")
      || rowTitleNode?.classList.contains("categoryitem")
      || titleScope.querySelector(".categoryitem"),
    );
    const statusIcon = gradeCell?.querySelector("i[aria-label], i[title]") ?? null;
    const item: GradeItem = parseGradeItem({
      name: title,
      item_type: category ? "category" : cleanText(titleScope.querySelector("img.itemicon")?.getAttribute("alt") ?? "") || (link ? "" : "manual"),
      grade: cleanTableCell(gradeCell),
      range: cleanTableCell(rangeCell),
      percentage: cleanTableCell(percentageCell),
      weight: cleanTableCell(weightCell),
      contribution: cleanTableCell(contributionCell),
      feedback: cleanTableCell(feedbackCell),
      url: link ? resolveUrl(baseUrl, link.getAttribute("href") ?? "") : "",
      status: statusIcon?.getAttribute("aria-label") ?? statusIcon?.getAttribute("title") ?? "",
    });
    report.items.push(item);
  }
  return report;
}

export function parseGradeOverviewRows(html: string | HTMLElement, baseUrl: string): Record<number, { course_name: string; grade: string; url: string }> {
  const rows: Record<number, { course_name: string; grade: string; url: string }> = {};
  if (typeof html === "string" && !html.includes("overview-grade")) return rows;
  const table = asMainRoot(html).querySelector("table#overview-grade");
  if (!table) {
    return rows;
  }
  for (const row of table.querySelectorAll("tbody tr, tr")) {
    const link = row.querySelector("td a[href]");
    if (!link) {
      continue;
    }
    const href = resolveUrl(baseUrl, link.getAttribute("href") ?? "");
    const courseId = numberQueryValue(href, "id");
    if (courseId === null) {
      continue;
    }
    const cells = row.querySelectorAll("td");
    rows[courseId] = {
      course_name: cleanNodeText(link),
      grade: cleanNodeText(cells[1]),
      url: href,
    };
  }
  return rows;
}

export function parseAssignmentHtml(html: string | HTMLElement, assignmentId: number, baseUrl: string, labels?: SiteLabels): Assignment {
  const root = asMainRoot(html);
  const feedback = root.querySelector(".feedback");
  const submissionRoot = root.querySelector(".submissionstatustable") ?? root;
  const textNode = submissionRoot.querySelector("[class*=full_assignsubmission_onlinetext_] .no-overflow")
    ?? submissionRoot.querySelector(".onlinetextsubmission, [class*=summary_assignsubmission_onlinetext_] .no-overflow, .assignsubmission_onlinetext .no-overflow");
  const submissionFiles: FileEntry[] = [];
  const seenSubmissionUrls = new Set<string>();
  for (const link of submissionRoot.querySelectorAll('.fileuploadsubmission a[href], a[href*="/assignsubmission_file/submission_files/"]')) {
    const url = resolveUrl(baseUrl, link.getAttribute("href") ?? "");
    if (!seenSubmissionUrls.has(url)) {
      seenSubmissionUrls.add(url);
      submissionFiles.push(fileEntry(cleanNodeText(link) || decodeURIComponent(new URL(url).pathname.split("/").at(-1) || "file"), url, baseUrl));
    }
  }
  const comments = submissionRoot.querySelectorAll(".comment-list .comment-message").map(node => ({
    author: cleanNodeText(node.querySelector(".user")),
    text: cleanNodeText(node.querySelector(".text")),
    time: cleanNodeText(node.querySelector(".time")),
  })).filter(comment => comment.text && !comment.text.includes("___content___"));
  const state = submissionRoot.querySelector(".submissionstatussubmitted") ? "submitted" : submissionRoot.querySelector(".submissionstatusdraft") ? "draft" : undefined;
  const due = extractLabeledText(root, "Due:", labels);
  const rootTable = tableCellLookup(root);
  const feedbackTable = feedback ? tableCellLookup(feedback) : null;
  const feedbackFiles = feedback ? parseFeedbackFiles(feedback, baseUrl) : [];
  const criteria = feedback ? parseFeedbackCriteria(feedback) : [];
  // Moodle cuts a long comment short and puts the whole one after it, in a box that a click opens.
  const wholeComment = feedback?.querySelector("[class*=full_assignfeedback_comments_]");
  const feedbackComments = wholeComment ? blockText(wholeComment) : feedbackTable ? lookupTableValue(feedbackTable, "Feedback comments", labels) : "";
  const introHtml = root.querySelector("#intro")?.innerHTML ?? "";
  return {
    id: assignmentId,
    name: pageTitle(root),
    ...activityContext(root),
    due_pretty: due,
    description: introHtml ? htmlToStructuredContent(introHtml, baseUrl).text : "",
    extension_due: lookupTableValue(rootTable, "Extension due date", labels),
    cutoff: lookupTableValue(rootTable, "Cut-off date", labels),
    ...(state ? { submission_state: state } : {}),
    submission: {
      ...(textNode ? { text: htmlToStructuredContent(textNode.innerHTML, baseUrl).text, text_html: textNode.innerHTML } : {}),
      files: submissionFiles,
      comments,
    },
    feedback: { comments: feedbackComments, files: feedbackFiles, criteria },
    submission_status: lookupTableValue(rootTable, "Submission status", labels),
    grading_status: lookupTableValue(rootTable, "Grading status", labels),
    time_remaining: lookupTableValue(rootTable, "Time remaining", labels),
    grade: lookupTableValue(rootTable, "Grade", labels),
    graded_on: feedbackTable ? lookupTableValue(feedbackTable, "Graded on", labels) : "",
    graded_by: feedbackTable ? lookupTableValue(feedbackTable, "Graded by", labels) : "",
    feedback_comments: feedbackComments,
    criteria,
    file_entries: [...parseIntroAttachments(root, baseUrl), ...feedbackFiles],
    url: `${baseUrl.replace(/\/$/, "")}/mod/assign/view.php?id=${assignmentId}`,
  };
}

export function assignmentCommentUrl(html: string | HTMLElement, baseUrl: string): string | undefined {
  const root = asMainRoot(html);
  if (Number(cleanNodeText(root.querySelector(".comment-link-count"))) <= 0) return undefined;
  const href = root.querySelector("a.showcommentsnonjs[href]")?.getAttribute("href");
  if (!href) return undefined;
  const url = new URL(resolveUrl(baseUrl, href));
  return url.origin === new URL(baseUrl).origin ? url.toString() : undefined;
}

// Rubrics and marking guides render the same tr.criterion rows but keep the
// marker's choice in different cells: a rubric ticks one level, a guide types a score.
function parseFeedbackCriteria(feedback: HTMLElement): FeedbackCriterion[] {
  const criteria: FeedbackCriterion[] = [];
  for (const row of feedback.querySelectorAll("tr.criterion")) {
    const level = row.querySelector("td.level.checked");
    const name = cleanNodeText(row.querySelector(".criterionshortname") ?? row.querySelector("td.description"));
    if (!name) continue;
    criteria.push({
      name,
      level: cleanNodeText(level?.querySelector(".definition")),
      score: cleanNodeText(row.querySelector("td.score") ?? level?.querySelector(".score")),
      remark: cleanTableCell(row.querySelector("td.remark")),
    });
  }
  return criteria;
}

// The teacher's files (spec, datasets) render in the same file tree markup as the
// student's own submission, so the pluginfile file area is the only reliable marker.
function parseIntroAttachments(root: HTMLElement, baseUrl: string): FileEntry[] {
  const entries: FileEntry[] = [];
  const seen = new Set<string>();
  for (const link of root.querySelectorAll('a[href*="/mod_assign/introattachment/"]')) {
    const url = resolveUrl(baseUrl, link.getAttribute("href") ?? "");
    if (seen.has(url)) continue;
    seen.add(url);
    const name = cleanNodeText(link) || decodeURIComponent(new URL(url).pathname.split("/").at(-1) || "file");
    entries.push(fileEntry(name, url, baseUrl));
  }
  return entries;
}

// Feedback files and annotated PDFs both arrive as plain pluginfile links in the feedback table.
function parseFeedbackFiles(feedback: HTMLElement, baseUrl: string): FileEntry[] {
  const entries: FileEntry[] = [];
  const seen = new Set<string>();
  for (const link of feedback.querySelectorAll('a[href*="pluginfile.php"]')) {
    const url = resolveUrl(baseUrl, link.getAttribute("href") ?? "");
    if (seen.has(url)) continue;
    seen.add(url);
    // "View annotated PDF..." is a prompt, not a name; the path carries the real filename.
    const label = cleanNodeText(link);
    const name = /\.\w{1,5}$/u.test(label) ? label : decodeURIComponent(new URL(url).pathname.split("/").at(-1) || "file");
    entries.push(fileEntry(name, url, baseUrl));
  }
  return entries;
}

export function parseQuizHtml(html: string | HTMLElement, quizId: number, baseUrl: string, labels?: SiteLabels): Quiz {
  const root = asMainRoot(html);
  const paragraphs = root.querySelectorAll("p").map((p) => cleanNodeText(p));
  const rootTable = tableCellLookup(root);
  return {
    id: quizId,
    name: pageTitle(root),
    ...activityContext(root),
    opens_pretty: extractLabeledText(root, "Opens:", labels),
    closes_pretty: extractLabeledText(root, "Closes:", labels),
    attempts_allowed: labeledParagraphFromLines(paragraphs, "Attempts allowed:", labels),
    time_limit: labeledParagraphFromLines(paragraphs, "Time limit:", labels),
    availability: cleanText(root.textContent.match(/This quiz is currently[^\n]+/i)?.[0] ?? ""),
    grade: lookupTableValue(rootTable, "Grade", labels),
    attempts: parseQuizAttempts(root, baseUrl, labels),
    url: `${baseUrl.replace(/\/$/, "")}/mod/quiz/view.php?id=${quizId}`,
  };
}

// Quiz info lines are sibling paragraphs, so whole-page text runs them together.
function labeledParagraphFromLines(lines: readonly string[], label: string, labels?: SiteLabels): string {
  const prefixes = labelTexts(label, labels).map(text => text.replace(/\s*[:：]$/u, "").toLowerCase());
  for (const line of lines) {
    const lower = line.toLowerCase();
    for (const prefix of prefixes) {
      if (lower.startsWith(prefix)) return cleanText(line.slice(prefix.length).replace(/^\s*[:：]/u, ""));
    }
  }
  return "";
}

// Each attempt is a card holding a summary table and a Review link; the attempt id
// only exists in that link, so cards without one (an attempt still in progress) are skipped.
function parseQuizAttempts(root: HTMLElement, baseUrl: string, labels?: SiteLabels): QuizAttempt[] {
  const attempts: QuizAttempt[] = [];
  for (const table of root.querySelectorAll("table.quizreviewsummary")) {
    const card = table.closest(".card") ?? table.parentNode;
    const link = card?.querySelector('a[href*="/mod/quiz/review.php"]');
    const reviewUrl = link ? resolveUrl(baseUrl, link.getAttribute("href") ?? "") : "";
    const id = numberQueryValue(reviewUrl, "attempt");
    if (!link || id === null) continue;
    const summary = labelled(tableValues(table), labels);
    const number = Number(cleanNodeText(card?.querySelector(".card-title")).match(/\d+/)?.[0] ?? attempts.length + 1);
    attempts.push({ id, number, status: summary("Status"), started: summary("Started"), completed: summary("Completed"), duration: summary("Duration"), marks: summary("Marks"), grade: summary("Grade"), review_url: reviewUrl });
  }
  return attempts;
}

export function parseQuizReviewHtml(html: string | HTMLElement, attemptId: number, baseUrl: string, labels?: SiteLabels): QuizAttemptReview {
  const root = asMainRoot(html);
  const summary = labelled(tableValues(root.querySelector("table.quizreviewsummary")), labels);
  const form = root.querySelector("form.questionflagsaveform");
  const url = `${baseUrl.replace(/\/$/, "")}/mod/quiz/review.php?attempt=${attemptId}`;
  return {
    id: attemptId,
    quiz_id: numberQueryValue(form?.getAttribute("action") ?? "", "cmid") ?? 0,
    course_id: parseCourseIdFromPageHtml(root) ?? 0,
    status: summary("Status"),
    started: summary("Started"),
    completed: summary("Completed"),
    duration: summary("Duration"),
    marks: summary("Marks"),
    grade: summary("Grade"),
    questions: root.querySelectorAll("div.que").map(parseQuizQuestion),
    url,
  };
}

// Single-pass DOM scan per question avoids ~13 separate CSS selector walks across every div.que.
function parseQuizQuestion(que: HTMLElement): QuizQuestion {
  let infoNode: HTMLElement | null = null;
  let qnoNode: HTMLElement | null = null;
  let stateNode: HTMLElement | null = null;
  let gradeNode: HTMLElement | null = null;
  let qtextNode: HTMLElement | null = null;
  let answerNode: HTMLElement | null = null;
  let essayNode: HTMLElement | null = null;
  let feedbackNode: HTMLElement | null = null;
  let rightAnswerNode: HTMLElement | null = null;
  let typedValue = "";
  const checkedInputs: HTMLElement[] = [];
  const selects: HTMLElement[] = [];
  const byId = new Map<string, HTMLElement>();

  const walk = (node: HTMLElement, inInfo: boolean, inAnswer: boolean, inOutcome: boolean): void => {
    for (const child of node.childNodes) {
      if (child.nodeType !== 1) continue;
      const el = child as HTMLElement;
      const tag = el.tagName;
      const idAttr = el.rawAttrs ? el.getAttribute("id") : undefined;
      if (idAttr) byId.set(idAttr, el);
      const cls = el.rawAttrs ? el.getAttribute("class") : undefined;

      if (tag === "INPUT") {
        const typeAttr = el.getAttribute("type")?.toLowerCase();
        if (inAnswer && el.hasAttribute("checked")) {
          checkedInputs.push(el);
        }
        if (!typedValue && (typeAttr === "text" || typeAttr === "number")) {
          typedValue = cleanText(el.getAttribute("value") ?? "");
        }
        continue;
      }
      if (tag === "SELECT") {
        selects.push(el);
        continue;
      }

      let nextInfo = inInfo;
      let nextAnswer = inAnswer;
      let nextOutcome = inOutcome;
      if (cls) {
        if (!infoNode && hasClassToken(cls, "info")) { infoNode = el; nextInfo = true; }
        if (nextInfo) {
          if (!qnoNode && hasClassToken(cls, "qno")) qnoNode = el;
          if (!stateNode && hasClassToken(cls, "state")) stateNode = el;
          if (!gradeNode && hasClassToken(cls, "grade")) gradeNode = el;
        } else if (!qnoNode && hasClassToken(cls, "qno")) {
          qnoNode = el;
        }
        if (!qtextNode && hasClassToken(cls, "qtext")) qtextNode = el;
        if (!answerNode && hasClassToken(cls, "answer")) { answerNode = el; nextAnswer = true; }
        if (nextAnswer && !essayNode && hasClassToken(cls, "qtype_essay_response")) essayNode = el;
        if (hasClassToken(cls, "outcome")) nextOutcome = true;
        if (nextOutcome && !feedbackNode && hasClassToken(cls, "feedback")) feedbackNode = el;
        if (!rightAnswerNode && hasClassToken(cls, "rightanswer")) rightAnswerNode = el;
      }
      walk(el, nextInfo, nextAnswer, nextOutcome);
    }
  };
  walk(que, false, false, false);

  const picked = checkedInputs.map((input) => {
    const label = input.getAttribute("aria-labelledby");
    return cleanTableCell(label ? byId.get(label) : input.parentNode);
  }).filter(Boolean);
  const selected = selects.map((select) => {
    for (const child of select.childNodes) {
      if (child.nodeType === 1 && (child as HTMLElement).tagName === "OPTION" && (child as HTMLElement).hasAttribute("selected")) {
        return cleanNodeText(child as HTMLElement);
      }
    }
    return cleanNodeText(select.querySelector("option[selected]"));
  }).filter(Boolean);
  const response = selects.length ? selected.join("; ") : picked.length ? picked.join("; ") : typedValue || blockText(essayNode ?? answerNode);
  return {
    number: Number(cleanNodeText(qnoNode) || 0),
    type: que.classList.value[1] ?? "",
    state: cleanNodeText(stateNode),
    mark: cleanNodeText(gradeNode).replace(/^Mark\s+/u, ""),
    text: blockText(qtextNode),
    response: response.replace(/\s*Word count: \d+$/u, ""),
    correct: blockText(rightAnswerNode).replace(/^The correct answers? (?:is|are):?\s*/iu, "").replace(/^'(.*)'\.?$/u, "$1"),
    feedback: blockText(feedbackNode),
  };
}

function hasClassToken(cls: string, token: string): boolean {
  const len = token.length;
  let pos = cls.indexOf(token);
  while (pos >= 0) {
    const beforeOk = pos === 0 || cls.charCodeAt(pos - 1) <= 32;
    const afterIdx = pos + len;
    const afterOk = afterIdx === cls.length || cls.charCodeAt(afterIdx) <= 32;
    if (beforeOk && afterOk) return true;
    pos = cls.indexOf(token, pos + 1);
  }
  return false;
}

// Essays and feedback are paragraphs; joining them without a break glues sentences together.
export function blockText(node: HTMLElement | null | undefined): string {
  if (!node) return "";
  if (node.nodeType === 1 && isUnwantedCellElement(node)) return "";
  const parts: string[] = [];
  collectFilteredText(node, isUnwantedCellElement, true, parts);
  return cleanText(parts.join("").replace("( Empty )", "(Empty)"));
}

/** Looks a summary row up by its English label or the site's own text for it. */
function labelled(values: Record<string, string>, labels?: SiteLabels): (label: string) => string {
  const byKey = new Map(Object.entries(values).map(([key, value]) => [labelKey(key), value]));
  return label => {
    for (const text of labelTexts(label, labels)) {
      const hit = byKey.get(labelKey(text));
      if (hit !== undefined) return hit;
    }
    return "";
  };
}

function tableValues(table: HTMLElement | null | undefined): Record<string, string> {
  const values: Record<string, string> = {};
  for (const row of table?.querySelectorAll("tr") ?? []) {
    const cells = row.querySelectorAll("th, td");
    if (cells.length >= 2) values[cleanNodeText(cells[0])] = cleanTableCell(cells[1]);
  }
  return values;
}

/** Indexes the first cell for each normalized row label in a single pass. */
function tableCellLookup(root: HTMLElement): Map<string, HTMLElement> {
  const map = new Map<string, HTMLElement>();
  for (const row of root.querySelectorAll("tr")) {
    const cells = row.querySelectorAll("th, td");
    if (cells.length < 2) continue;
    const key = labelKey(cleanNodeText(cells[0]));
    if (key && !map.has(key)) map.set(key, cells[1]);
  }
  return map;
}

function lookupTableValue(map: Map<string, HTMLElement>, label: string, labels?: SiteLabels): string {
  for (const text of labelTexts(label, labels)) {
    const cell = map.get(labelKey(text));
    if (cell) return cleanTableCell(cell);
  }
  return "";
}

export function parseResourceHtml(html: string | HTMLElement, resourceId: number, baseUrl: string): Resource {
  const root = asMainRoot(html);
  const link = root.querySelector(".resourceworkaround a[href], .resourcecontent a[href], a.resourceworkaround[href]");
  const embed = root.querySelector(".resourcecontent iframe[src], .resourcecontent object[data], .resourcecontent embed[src]");
  const rawUrl = link?.getAttribute("href") || embed?.getAttribute("src") || embed?.getAttribute("data") || "";
  const targetUrl = rawUrl ? resolveUrl(baseUrl, rawUrl) : "";
  const targetName = cleanNodeText(link) || (targetUrl ? decodeURIComponent(new URL(targetUrl).pathname.split("/").at(-1) || "file") : "");
  return {
    id: resourceId,
    name: pageTitle(root),
    ...activityContext(root),
    target_name: targetName,
    target_url: targetUrl,
    file_entries: targetName && targetUrl ? [fileEntry(targetName, targetUrl, baseUrl)] : [],
    url: `${baseUrl.replace(/\/$/, "")}/mod/resource/view.php?id=${resourceId}`,
  };
}

export function parseLinkHtml(html: string | HTMLElement, linkId: number, baseUrl: string): Link {
  const root = asMainRoot(html);
  const link = root.querySelector(".urlworkaround a[href], .mod_url-content a[href], .externalurl a[href]");
  return {
    id: linkId,
    name: pageTitle(root),
    ...activityContext(root),
    target_url: link?.getAttribute("href") ?? "",
    url: `${baseUrl.replace(/\/$/, "")}/mod/url/view.php?id=${linkId}`,
  };
}

export function parsePageHtml(html: string | HTMLElement, pageId: number, baseUrl: string): Page {
  const root = asMainRoot(html);
  const content = first(root, [".box.generalbox", ".activity-description", "[data-region='page-content']", "main"]);
  return {
    id: pageId,
    name: pageTitle(root),
    ...activityContext(root),
    content_text: content ? htmlToStructuredContent(content.innerHTML, baseUrl).text : "",
    url: `${baseUrl.replace(/\/$/, "")}/mod/page/view.php?id=${pageId}`,
  };
}

// The readable part of a page, or of a book's print view, fit to save as a file. It must
// read the same on every request, so it drops what Moodle stamps per view: the book's
// "Printed by <you> · Date <now>" box and the print link. Scripts go too; a page that
// redirects in the browser would otherwise redirect the saved copy.
export function parseSavedDocumentHtml(html: string | HTMLElement, baseUrl: string): HTMLElement | undefined {
  const root = asMainRoot(html);
  const content = first(root, [".book", "[role='main']", "#region-main"]);
  if (!content || !cleanNodeText(content)) return undefined;
  for (const node of content.querySelectorAll(".book_info, .hidden-print, script, meta, link, noscript")) node.remove();
  for (const node of content.querySelectorAll("*")) {
    for (const name of Object.keys(node.attributes)) {
      if (/^on/iu.test(name)) node.removeAttribute(name);
    }
    for (const name of ["href", "src"]) {
      const value = node.getAttribute(name);
      if (value && !value.startsWith("#") && !value.startsWith("data:")) node.setAttribute(name, resolveUrl(baseUrl, value));
    }
  }
  return content;
}

export function parseFolderHtml(html: string | HTMLElement, folderId: number, baseUrl: string): Folder {
  const root = asMainRoot(html);
  const seenUrls = new Set<string>();
  const fileEntries: FileEntry[] = [];
  for (const link of root.querySelectorAll(".foldertree a[href], .fp-filename-icon a[href]")) {
    const name = cleanNodeText(link);
    const url = resolveUrl(baseUrl, link.getAttribute("href") ?? "");
    if (!name || !url || seenUrls.has(url)) continue;
    seenUrls.add(url);
    fileEntries.push(fileEntry(name, url, baseUrl));
  }
  return {
    id: folderId,
    name: pageTitle(root),
    ...activityContext(root),
    files: unique(fileEntries.map((entry) => entry.name)),
    file_entries: fileEntries,
    url: `${baseUrl.replace(/\/$/, "")}/mod/folder/view.php?id=${folderId}`,
  };
}

export function parseForumDiscussionHtml(html: string | HTMLElement, baseUrl: string, discussionId: number): ForumDiscussion {
  const root = asMainRoot(html);
  let postElements = root.querySelectorAll("div.forumpost[data-post-id]");
  if (!postElements.length) {
    postElements = root.querySelectorAll("article[data-post-id]");
  }

  const [groupId, groupName] = parseForumDiscussionGroupHtml(root);
  const baseNoSlash = baseUrl.replace(/\/$/, "");
  const posts: ForumPost[] = [];

  for (const element of postElements) {
    const postId = safeInt(element.getAttribute("data-post-id"));
    if (!postId) {
      continue;
    }

    const parentLink = element.querySelectorAll('a[data-region="post-action"][href]').map(link => new URL(link.getAttribute("href")!, baseUrl)).find(url =>
      url.pathname.endsWith("/mod/forum/discuss.php") && Number(url.searchParams.get("d")) === discussionId && /^#p\d+$/.test(url.hash) && Number(url.hash.slice(2)) !== postId,
    );
    const header = first(element, ["header", ".header"]);
    const subject = cleanNodeText(
      (header ? header.querySelector("h3") : null) ?? first(element, ["h3", "[data-region='post-title']"]),
    );
    const authorLink =
      (header ? header.querySelector('a[href*="/user/"]') : null)
      ?? first(element, ['a[href*="/user/"]', 'a[href*="/user/profile.php"]']);
    const messageElement = first(element, [
      ".post-content-container",
      ".content",
      "[data-region='post-content']",
      "[data-region-content='forum-post-core']",
    ]);
    const messageHtml = messageElement?.innerHTML ?? "";
    const structured = htmlToStructuredContent(messageHtml, baseUrl);

    posts.push({
      id: postId,
      discussion_id: discussionId,
      subject,
      message_html: messageHtml,
      message_text: structured.text,
      image_urls: structured.image_urls,
      links: structured.links,
      tables: structured.tables,
      author: {
        id: 0,
        fullname: cleanNodeText(authorLink),
        profile_url: authorLink ? resolveUrl(baseUrl, authorLink.getAttribute("href") ?? "") : "",
        profile_image_url: "",
      },
      attachments: element.querySelectorAll('.attachments a[href*="pluginfile.php"]').map(link => ({ name: cleanNodeText(link), size: 0, url: resolveUrl(baseUrl, link.getAttribute("href") ?? "") })),
      parent_id: safeInt(element.getAttribute("data-parent-post-id")) || safeInt(parentLink?.hash.slice(2)),
      time_created: 0,
      time_modified: 0,
      created_pretty: cleanNodeText(header ? first(header, [".date", "time"]) : null),
      unread: false,
      is_deleted: false,
      is_private_reply: false,
      url: `${baseNoSlash}/mod/forum/discuss.php?d=${discussionId}#p${postId}`,
      reply_url: `${baseNoSlash}/mod/forum/post.php?reply=${postId}#mformforum`,
    });
  }

  return {
    id: discussionId,
    subject: posts[0]?.subject ?? "",
    course_id: 0,
    forum_id: parseForumViewCmidFromDiscussionHtml(root) ?? 0,
    group_id: groupId,
    group_name: groupName,
    url: `${baseNoSlash}/mod/forum/discuss.php?d=${discussionId}`,
    posts,
  };
}

export function parseForumViewCmidFromDiscussionHtml(html: string | HTMLElement): number | null {
  const root = asRoot(html);
  const link = first(root, ['a[href*="/mod/forum/view.php?id="]', 'a[href*="mod/forum/view.php?id="]']);
  const href = link?.getAttribute("href") ?? "";
  if (!href) {
    return null;
  }
  const url = parseMaybeUrl(href, "https://moodle.invalid");
  if (!url || !url.pathname.endsWith("/mod/forum/view.php")) {
    return null;
  }
  return numericQueryValue(url, "id");
}

export function parseForumDiscussionRefsHtml(html: string | HTMLElement, baseUrl: string): ForumDiscussionRef[] {
  const root = asMainRoot(html);
  const refs: ForumDiscussionRef[] = [];
  const seen = new Set<number>();

  for (const link of root.querySelectorAll('a[href*="discuss.php?d="]')) {
    const href = link.getAttribute("href") ?? "";
    const url = parseMaybeUrl(href, baseUrl);
    if (!url || !url.pathname.endsWith("/mod/forum/discuss.php")) {
      continue;
    }
    const discussionId = numericQueryValue(url, "d");
    if (!discussionId || seen.has(discussionId)) {
      continue;
    }
    const subject = cleanNodeText(link);
    const subjectLower = subject.toLowerCase();
    if (!subject || subjectLower === "permalink" || subjectLower === "discuss") {
      continue;
    }
    seen.add(discussionId);
    const row = link.closest('[data-region="discussion-list-item"], tr');
    const replyCount = row?.querySelector("td.text-center > span");
    const author = row?.querySelector(".author .author-info > div, .author a[href*='/user/']");
    refs.push({
      id: discussionId,
      subject,
      ...(row ? { pinned: row.classList.contains("pinned"), author: cleanNodeText(author), ...(replyCount ? { replies: Number(cleanNodeText(replyCount)) || 0 } : {}), unread: Number(cleanNodeText(row.querySelector("td.text-center a.badge"))) || 0 } : {}),
      group_id: 0,
      group_name: "",
      url: resolveUrl(baseUrl, href),
    });
  }

  return refs;
}

export function parseForumGroupsHtml(html: string | HTMLElement): Array<[number, string]> {
  const root = asRoot(html);
  const select = first(root, ["form#selectgroup select[name='group']", "select[name='group']"]);
  if (!select) {
    return [];
  }

  const groups: Array<[number, string]> = [];
  const seen = new Set<string>();
  for (const option of select.querySelectorAll("option")) {
    const groupId = safeInt(option.getAttribute("value"));
    if (!groupId) {
      continue;
    }
    const groupName = cleanNodeText(option);
    const key = `${groupId}:${groupName}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    groups.push([groupId, groupName]);
  }
  return groups;
}

export function parseForumGroupIdsHtml(html: string | HTMLElement): number[] {
  return parseForumGroupsHtml(html).map(([groupId]) => groupId);
}

export function parseForumDiscussionGroupHtml(html: string | HTMLElement): [number, string] {
  const root = asRoot(html);
  const groupId = safeInt(root.querySelector("form#mformforum input[name='groupid']")?.getAttribute("value"));
  return [groupId, selectedGroupName(root, groupId)];
}

function selectedGroupName(root: HTMLElement, groupId: number): string {
  if (groupId <= 0) {
    return "";
  }
  for (const selector of ["select[name='groupinfo']", "select[name='group']"]) {
    const option = root.querySelector(selector)?.querySelector(`option[value='${groupId}']`) ?? null;
    if (option) {
      return cleanNodeText(option);
    }
  }
  return "";
}

function moodleDocsErrorCode(root: HTMLElement): string | undefined {
  for (const link of root.querySelectorAll("a[href*='/error/']")) {
    const href = link.getAttribute("href") ?? "";
    const code = href.match(/\/error\/[^/]+\/([a-z][a-z0-9_]*)/iu)?.[1];
    if (code) {
      return code;
    }
  }
  return undefined;
}

function cleanNodeText(node: HTMLElement | null | undefined): string {
  return node ? cleanText(node.textContent) : "";
}

function first(root: HTMLElement, selectors: string[]): HTMLElement | null {
  for (const selector of selectors) {
    const match = root.querySelector(selector);
    if (match) {
      return match;
    }
  }
  return null;
}

function safeInt(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  return 0;
}

function parseMaybeUrl(href: string, baseUrl: string): URL | null {
  try {
    return new URL(href, baseUrl);
  } catch {
    return null;
  }
}

function numericQueryValue(url: URL, key: string): number | null {
  const value = url.searchParams.get(key);
  if (!value || !/^\d+$/.test(value)) {
    return null;
  }
  return Number(value);
}

/** The theme decides the markup every scraper reads, so a support report names it. */
export function parseSiteTheme(html: string): string | undefined {
  return stringValue(parseMoodleConfig(html).theme) || undefined;
}

export function parseMoodleConfig(html: string): Record<string, unknown> {
  const match = html.match(/M\.cfg\s*=\s*({[\s\S]*?});/);
  if (!match) {
    return {};
  }
  try {
    return JSON.parse(match[1]) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function extractSitename(root: HTMLElement): string {
  const site = cleanNodeText(root.querySelector(".sitename"));
  if (site) return site;
  const title = cleanNodeText(root.querySelector("title"));
  return title.includes("|") ? title.split("|").at(-1)?.trim() ?? title : title;
}

function pageTitle(root: HTMLElement): string {
  const heading = cleanNodeText(root.querySelector("h1"));
  // Boost puts the activity name in the page's h1; Classic and the themes built on it keep
  // the course name there and open the main region with the activity's h2. The document
  // title reads "COURSE: Activity | Site", so the heading that ends later in it is the
  // activity's, even when a course's full name is also its short name.
  const main = cleanNodeText(root.querySelector("#region-main h2"));
  const title = cleanNodeText(root.querySelector("title"));
  const separator = title.lastIndexOf(" | ");
  const named = separator < 0 ? title : title.slice(0, separator);
  if (main && endIn(named, main) > endIn(named, heading)) return main;
  return heading || main;
}

function endIn(text: string, part: string): number {
  const at = part ? text.lastIndexOf(part) : -1;
  return at < 0 ? -1 : at + part.length;
}

function activityContext(root: HTMLElement): { course_id: number; course_name: string; section_name: string } {
  const context = { course_id: parseCourseIdFromPageHtml(root) ?? 0, course_name: "", section_name: "" };
  const breadcrumbs = root.querySelectorAll('nav[aria-label="Breadcrumb"] a[href], #page-navbar .breadcrumb a[href]');
  const links = breadcrumbs.length ? breadcrumbs : root.querySelectorAll('a[href*="/course/view.php?id="]');
  for (const link of links) {
    const href = link.getAttribute("href") ?? "";
    // Moodle 4.4 links a section to /course/section.php?id=SECTION, whose id is not the
    // course's; only /course/view.php carries the course id.
    const sectionPage = /\/course\/section\.php\b/u.test(href);
    const courseId = /\/course\/view\.php\b/u.test(href) ? numberQueryValue(href, "id") : null;
    if (courseId !== null) {
      context.course_id = courseId;
    }
    if (sectionPage || numberQueryValue(href, "section") !== null) {
      context.section_name = cleanNodeText(link);
    } else if (courseId !== null) {
      context.course_name ||= cleanNodeText(link);
    }
  }
  return context;
}

function extractLabeledText(root: HTMLElement, label: string, labels?: SiteLabels): string {
  const wanted = new Set(labelTexts(label, labels).map(labelKey));
  for (const node of root.querySelectorAll("strong, b")) {
    const text = cleanNodeText(node);
    if (!wanted.has(labelKey(text))) {
      continue;
    }
    const parent = node.parentNode as HTMLElement | null;
    return cleanText(parent?.textContent.replace(text, "") ?? "");
  }
  return "";
}

function cleanTableCell(node: HTMLElement | null | undefined): string {
  if (!node) {
    return "";
  }
  if (node.nodeType === 1 && isUnwantedCellElement(node)) {
    return "";
  }
  const parts: string[] = [];
  collectFilteredText(node, isUnwantedCellElement, false, parts);
  return cleanText(parts.join("").replace("( Empty )", "(Empty)"));
}

function numberQueryValue(href: string, key: string): number | null {
  try {
    return numericQueryValue(new URL(href, "https://moodle.invalid"), key);
  } catch {
    return null;
  }
}

function numberValue(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return 0;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function fileEntry(name: string, url: string, baseUrl: string): FileEntry {
  return {
    name,
    url,
    requires_authentication: isSiteUrl(baseUrl, url),
  };
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}
