import type { SiteConfig, SitePublishedFile } from "./site";
import { isMarkdownPath } from "./siteText";
import { FOLDER_MARKER_FILENAME } from "./constants";

/**
 * Which notes belong to a website. The owner ticks folders and notes; that becomes two lists of paths: `include` and
 * `exclude`. A note belongs to the site when the most specific rule covering it (the longest path) is an include. A folder
 * rule covers everything below it, so a note added to a ticked folder later is part of the site without another tick.
 */

type Rules = Pick<SiteConfig, "include" | "exclude">;

/** True when `rule` is `path` itself or one of its parent folders ("" stands for the whole vault). */
export function ruleCovers(rule: string, path: string): boolean {
  return rule === "" || path === rule || path.startsWith(`${rule}/`);
}

/** The rule that decides `path`, or null when none covers it. An exclude wins a tie. */
export function siteRuleOf(rules: Rules, path: string): "include" | "exclude" | null {
  let best = -1;
  let state: "include" | "exclude" | null = null;
  for (const rule of rules.include) {
    if (ruleCovers(rule, path) && rule.length > best) {
      best = rule.length;
      state = "include";
    }
  }
  for (const rule of rules.exclude) {
    if (ruleCovers(rule, path) && rule.length >= best) {
      best = rule.length;
      state = "exclude";
    }
  }
  return state;
}

export function isPathInSite(rules: Rules, path: string): boolean {
  return siteRuleOf(rules, path) === "include";
}

/** Hidden files (dot files, the folder markers) never become pages or images of a site. */
export function isSiteCandidate(path: string): boolean {
  return !path.split("/").some((part) => part.startsWith(".")) && !path.endsWith(FOLDER_MARKER_FILENAME);
}

/** The notes of the vault that the rules select. */
export function selectSiteNotes<F extends { path: string }>(rules: Rules, files: Iterable<F>): F[] {
  const out: F[] = [];
  for (const f of files) if (isMarkdownPath(f.path) && isSiteCandidate(f.path) && isPathInSite(rules, f.path)) out.push(f);
  return out;
}

/** How much of a folder the site covers, for a three-state checkbox. A folder without notes follows its own rule. */
export function siteFolderState(rules: Rules, folder: string, notePaths: Iterable<string>): "all" | "none" | "some" {
  let inside = 0;
  let selected = 0;
  for (const path of notePaths) {
    if (path === folder || !ruleCovers(folder, path)) continue;
    inside++;
    if (isPathInSite(rules, path)) selected++;
  }
  if (inside === 0) return isPathInSite(rules, folder) ? "all" : "none";
  return selected === 0 ? "none" : selected === inside ? "all" : "some";
}

/** Drops rules that change nothing (an include inside an include, an exclude with nothing included above it). */
function normalize(rules: Rules): Rules {
  const all = [
    ...rules.include.map((path) => ({ path, include: true })),
    ...rules.exclude.map((path) => ({ path, include: false })),
  ].sort((a, b) => a.path.length - b.path.length || Number(a.include) - Number(b.include));
  const kept: Rules = { include: [], exclude: [] };
  const seen = new Set<string>();
  for (const rule of all) {
    if (seen.has(rule.path)) continue; // the same path in both lists: the exclude (sorted first) wins
    seen.add(rule.path);
    const inherited = isPathInSite(kept, rule.path);
    if (inherited === rule.include) continue;
    (rule.include ? kept.include : kept.exclude).push(rule.path);
  }
  return kept;
}

/** Puts a folder or note into the site (`include`) or takes it out, with as few rules as possible. */
export function setSiteSelection(rules: Rules, path: string, include: boolean): Rules {
  const rest: Rules = {
    include: rules.include.filter((rule) => !ruleCovers(path, rule)),
    exclude: rules.exclude.filter((rule) => !ruleCovers(path, rule)),
  };
  if (isPathInSite(rest, path) !== include) (include ? rest.include : rest.exclude).push(path);
  return normalize(rest);
}

/** Follows a rename of a file or folder: rules on the old path (or below it) and the start page move along. Null if nothing changed. */
export function renameSiteRules(config: SiteConfig, oldPath: string, newPath: string): SiteConfig | null {
  const move = (path: string): string => (path === oldPath ? newPath : path.startsWith(`${oldPath}/`) ? newPath + path.slice(oldPath.length) : path);
  const include = config.include.map(move);
  const exclude = config.exclude.map(move);
  const home = config.home === null ? null : move(config.home);
  const changed = include.some((p, i) => p !== config.include[i]) || exclude.some((p, i) => p !== config.exclude[i]) || home !== config.home;
  return changed ? { ...config, include, exclude, home } : null;
}

/** Paths named by the rules or as start page that are not in the vault any more (renamed elsewhere or deleted). */
export function missingSitePaths(config: SiteConfig, existing: Set<string>): string[] {
  const paths = [...config.include, ...config.exclude, ...(config.home ? [config.home] : [])];
  return [...new Set(paths.filter((p) => p !== "" && !existing.has(p)))];
}

export interface SitePendingChanges {
  added: number;
  changed: number;
  removed: number;
  /** Title, start page or options changed since the last publish. */
  settings: boolean;
  total: number;
}

/**
 * What would change if the site were published now, from the file list alone (no note has to be read): notes that are
 * new in the selection, notes and images whose content or place changed, notes that left the selection.
 */
export function sitePendingChanges(config: SiteConfig, files: Iterable<{ id: string; path: string; hash: string }>): SitePendingChanges {
  const settingsChanged = config.dirty === true;
  const byId = new Map<string, { id: string; path: string; hash: string }>();
  for (const f of files) byId.set(f.id, f);
  const published = config.published;
  let added = 0;
  let changed = 0;
  let removed = 0;
  const selected = new Set<string>();
  for (const f of selectSiteNotes(config, byId.values())) {
    selected.add(f.id);
    const before: SitePublishedFile | undefined = published[f.id];
    if (!before) added++;
    else if (before.h !== f.hash || before.p !== f.path) changed++;
  }
  for (const [id, before] of Object.entries(published)) {
    const now = byId.get(id);
    if (before.a) {
      if (!now || now.hash !== before.h) changed++;
      continue;
    }
    if (!selected.has(id) && !before.x) removed++;
  }
  const total = added + changed + removed + (settingsChanged ? 1 : 0);
  return { added, changed, removed, settings: settingsChanged, total };
}
