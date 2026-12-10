/**
 * Text helpers for websites, shared by the publishing side (web app, plugin) and the reader, so a link resolves the same
 * way wherever it is looked at.
 */

const WIKILINK_RE = /(!?)\[\[([^\[\]\n]+?)\]\]/g;
const MDLINK_RE = /(!?)\[[^\[\]\n]*\]\(([^()\n]+?)\)/g;
const FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;
const HEADING_RE = /^(#{1,6})[ \t]+(.+?)[ \t#]*$/;

export const SITE_IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
};

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function isMarkdownPath(path: string): boolean {
  return extensionOf(path) === "md";
}

/** MIME type of an image a site may carry, or null (SVG is never one: it can hold scripts). */
export function siteImageMime(path: string): string | null {
  return SITE_IMAGE_MIME[extensionOf(path)] ?? null;
}

/** "Folder/Note.md" -> "Note". */
export function noteTitle(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return isMarkdownPath(name) ? name.slice(0, -3) : name;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Blanks out fenced code blocks and inline code so their content is not taken for links. */
function maskCode(text: string): string {
  let out = text.replace(/^(```|~~~)[^\n]*\n[\s\S]*?(?:\n\1[^\n]*(?=\n|$)|$)/gm, (m) => m.replace(/[^\n]/g, " "));
  out = out.replace(/`[^`\n]*`/g, (m) => " ".repeat(m.length));
  return out;
}

/** `Note#Heading|Alias` -> target, anchor and alias. */
export function splitLinkInner(inner: string): { target: string; anchor: string | null; alias: string | null } {
  let rest = inner;
  let alias: string | null = null;
  const pipe = rest.indexOf("|");
  if (pipe !== -1) {
    alias = rest.slice(pipe + 1).trim() || null;
    rest = rest.slice(0, pipe);
  }
  let anchor: string | null = null;
  const hash = rest.indexOf("#");
  if (hash !== -1) {
    anchor = rest.slice(hash + 1).trim() || null;
    rest = rest.slice(0, hash);
  }
  return { target: rest.trim(), anchor, alias };
}

/** The target part of a Markdown link URL that points into the vault, or null for a web address / in-page anchor. */
export function markdownLinkTarget(url: string): { target: string; anchor: string | null } | null {
  const clean = url.trim().split(/\s+"/)[0].replace(/^<|>$/g, "");
  if (/^[a-z][a-z0-9+.-]*:/i.test(clean) || clean.startsWith("#") || !clean) return null;
  const hash = clean.indexOf("#");
  const target = safeDecode(hash === -1 ? clean : clean.slice(0, hash));
  const anchor = hash === -1 ? null : safeDecode(clean.slice(hash + 1)) || null;
  return target ? { target, anchor } : null;
}

/** Every link and embed target in a note (wikilinks and Markdown links into the vault), as written, without anchors. */
export function linkTargets(markdown: string): string[] {
  const body = maskCode(markdown);
  const out = new Set<string>();
  for (const m of body.matchAll(WIKILINK_RE)) {
    const { target } = splitLinkInner(m[2]);
    if (target) out.add(target);
  }
  for (const m of body.matchAll(MDLINK_RE)) {
    const parsed = markdownLinkTarget(m[2]);
    if (parsed) out.add(parsed.target);
  }
  return [...out];
}

/** True when the note's front matter says `publish: false` (also `no`, `off`, `0`): it never goes online. */
export function isMarkedPrivate(markdown: string): boolean {
  const fm = FRONTMATTER_RE.exec(markdown);
  if (!fm) return false;
  return /^publish[ \t]*:[ \t]*["']?(false|no|off|0)["']?[ \t]*$/im.test(fm[1]);
}

/** What goes online of a note: without front matter and without `%%comments%%`, which are not shown when reading. */
export function publishableMarkdown(markdown: string): string {
  const fm = FRONTMATTER_RE.exec(markdown);
  const body = fm ? markdown.slice(fm[0].length) : markdown;
  return body.replace(/%%[\s\S]*?%%/g, "");
}

/** Readable plain text of a note for the search: Markdown syntax removed, link aliases kept. Capped at `max` characters. */
export function plainTextOf(markdown: string, max = 100_000): string {
  return markdown
    .replace(/^(```|~~~)[^\n]*$/gm, " ")
    .replace(/!\[\[[^\]]*\]\]/g, " ")
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, t: string, a?: string) => a ?? splitLinkInner(t).target)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]*(#{1,6}|>|[-*+]|\d+\.)[ \t]+(\[[ xX]\][ \t]+)?/gm, "")
    .replace(/[*_~=`|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** Heading text without link and emphasis syntax. */
export function stripHeadingMarkup(s: string): string {
  return s
    .replace(/!?\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, t: string, a?: string) => a ?? t)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_~=`]/g, "")
    .trim();
}

/** Id of a heading in a rendered page: lower case, letters and digits joined by dashes. */
export function headingSlug(text: string): string {
  return (
    stripHeadingMarkup(text)
      .toLowerCase()
      .normalize("NFKC")
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "") || "section"
  );
}

/** The section under the heading called `heading` (up to the next heading of the same or a higher level), or null. */
export function sectionOf(markdown: string, heading: string): string | null {
  const lines = markdown.split("\n");
  const wanted = headingSlug(heading);
  let start = -1;
  let level = 0;
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const fenceMatch = /^(```|~~~)/.exec(lines[i]);
    if (fenceMatch) fence = fence === null ? fenceMatch[1] : fence === fenceMatch[1] ? null : fence;
    if (fence !== null && !fenceMatch) continue;
    const m = HEADING_RE.exec(lines[i]);
    if (!m) continue;
    if (start === -1) {
      if (headingSlug(m[2]) === wanted) {
        start = i;
        level = m[1].length;
      }
    } else if (m[1].length <= level) {
      return lines.slice(start, i).join("\n");
    }
  }
  return start === -1 ? null : lines.slice(start).join("\n");
}

// --- Resolving links the way the vault does ---

export interface LinkIndex<F extends { path: string }> {
  byPath: Map<string, F>;
  byName: Map<string, F[]>;
}

function dirnameOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

export function buildLinkIndex<F extends { path: string }>(files: Iterable<F>): LinkIndex<F> {
  const byPath = new Map<string, F>();
  const byName = new Map<string, F[]>();
  for (const f of files) {
    byPath.set(f.path.toLowerCase(), f);
    const name = noteTitle(f.path).toLowerCase();
    const list = byName.get(name);
    if (list) list.push(f);
    else byName.set(name, [f]);
  }
  return { byPath, byName };
}

/**
 * The file a link target points to: an exact path first (with or without ".md"), then the note or file of that name -
 * when several share it, the one in the linking note's folder, then the one with the shortest path.
 */
export function resolveLinkTarget<F extends { path: string }>(index: LinkIndex<F>, target: string, fromPath = ""): F | null {
  const lower = target.trim().replace(/^\/+/, "").toLowerCase();
  if (!lower) return null;
  const noMd = lower.replace(/\.md$/, "");
  const ambiguous = (index.byName.get(noMd)?.length ?? 0) > 1;
  const exact = index.byPath.get(lower) ?? index.byPath.get(`${lower}.md`) ?? null;
  if (exact && (lower.includes("/") || !ambiguous)) return exact;

  const base = noMd.slice(noMd.lastIndexOf("/") + 1);
  const candidates = (index.byName.get(base) ?? []).filter((f) => {
    if (!noMd.includes("/")) return true;
    const p = (isMarkdownPath(f.path) ? f.path.slice(0, -3) : f.path).toLowerCase();
    return p === noMd || p.endsWith(`/${noMd}`);
  });
  if (candidates.length === 0) return exact;
  if (candidates.length === 1) return candidates[0];
  const fromDir = dirnameOf(fromPath);
  return [...candidates].sort((a, b) => {
    const sa = dirnameOf(a.path) === fromDir ? 0 : 1;
    const sb = dirnameOf(b.path) === fromDir ? 0 : 1;
    return sa - sb || a.path.length - b.path.length || a.path.localeCompare(b.path);
  })[0];
}
