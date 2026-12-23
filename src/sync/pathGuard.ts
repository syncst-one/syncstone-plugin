/**
 * Checks for paths that come from the server. They are written by other devices (and, in a shared vault, by other
 * people), so a path is looked at before anything here is written, moved or deleted under it.
 */

/**
 * True for a file outside the vault. Since Obsidian 1.14.4 such a file can be opened on the desktop: it is a `TFile`, its path is
 * "file:" plus the path on disk, and the vault reads, writes and deletes it and sends its change events like for any note.
 */
export function isExternalPath(path: string): boolean {
  return /^\s*file:/i.test(path);
}

/** False for anything that could leave the vault root: parent segments, absolute or drive paths, backslashes, external files. */
export function isInsideVault(path: string): boolean {
  return !(
    path.includes("\\") ||
    path.includes("\u0000") ||
    path.startsWith("/") ||
    /^[a-zA-Z]:/.test(path) ||
    isExternalPath(path) ||
    path.split("/").some((segment) => segment === ".." || segment === ".")
  );
}

/**
 * One path segment the way file systems compare it: without upper/lower case, compatibility characters, invisible
 * characters (ignored by some Mac disks) and the dots and spaces at the end that Windows drops.
 */
function foldSegment(segment: string): string {
  return segment
    .normalize("NFKC")
    .replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, "")
    .toLowerCase()
    .replace(/[. ]+$/, "");
}

function foldPath(path: string): string[] {
  return path.split(/[\\/]+/).map(foldSegment).filter((segment) => segment !== "");
}

/** True when `path` is `folder` or lies in it, in any spelling the disk would take for the same place. */
export function isSameOrBelow(path: string, folder: string): boolean {
  const parts = foldPath(path);
  const root = foldPath(folder);
  return root.length > 0 && root.every((segment, i) => parts[i] === segment);
}

/** `name` is the short name ("OBSIDI~1") Windows keeps for `folder` (".obsidian"). */
function isShortNameOf(name: string, folder: string): boolean {
  const base = folder.replace(/[. ]/g, "").slice(0, 6);
  return base !== "" && name.startsWith(`${base}~`) && /^\d+$/.test(name.slice(base.length + 1));
}

/**
 * Folders the file sync never touches, however the path is written: Obsidian's settings folder (it has its own sync,
 * ConfigSyncEngine) and the data of a Git repository in the vault. Also files outside the vault.
 */
export function isProtectedPath(path: string, configDir: string): boolean {
  if (isExternalPath(path) || isSameOrBelow(path, configDir)) return true;
  const parts = foldPath(path);
  const root = foldPath(configDir);
  if (parts.length > 0 && root.length > 0 && isShortNameOf(parts[0], root[0])) return true;
  return parts.some((segment) => segment === ".git" || isShortNameOf(segment, ".git"));
}
