import { normalizePath, TFile, TFolder, type App } from "obsidian";
import { isExternalPath, isInsideVault } from "./pathGuard.js";

/**
 * Remote paths are authored by other devices of the vault. Reject anything that could leave the vault root
 * (parent segments, absolute or drive paths, backslashes) before it reaches a write, rename or delete.
 */
export function assertInsideVault(path: string): void {
  if (!isInsideVault(path)) throw new Error("Refusing a path outside the vault: " + JSON.stringify(path));
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/**
 * Thin wrapper around Obsidian's high-level Vault API for binary file I/O.
 * Deliberately uses `this.app.vault` (not `vault.adapter` directly, and
 * never Node's `fs`) so that:
 *  - it works identically on desktop (Electron) and mobile (Capacitor
 *    WebView), since `this.app.vault` is backed by whichever concrete
 *    adapter Obsidian chose for the current platform;
 *  - normal Obsidian bookkeeping (the file/metadata cache, other plugins'
 *    vault event listeners, the file explorer) stays consistent, which
 *    calling `vault.adapter` directly can silently bypass.
 */
export class FileSystemAdapter {
  constructor(private readonly app: App) {}

  /**
   * All files currently in the vault. `vault.getFiles()` is the idiomatic
   * Obsidian API for "every file in the vault": it reads from Obsidian's
   * already-built file index rather than manually walking the adapter, and
   * it naturally excludes the `.obsidian` config directory and Obsidian's
   * own internal bookkeeping - exactly the set of files a sync plugin like
   * this one should be syncing. (We deliberately did NOT use
   * `adapter.list()` recursively for this, which would require re-inventing
   * that exclusion logic by hand.)
   */
  listAllFiles(): TFile[] {
    return this.app.vault.getFiles();
  }

  /** Never a file outside the vault, which Obsidian would hand out for its "file:" path. */
  getFileByPath(path: string): TFile | null {
    const normalized = normalizePath(path);
    if (isExternalPath(normalized)) return null;
    const file = this.app.vault.getAbstractFileByPath(normalized);
    return file instanceof TFile ? file : null;
  }

  /** Lower-cased path -> file, for `getFileByPathIgnoringCase`. Built on first use, then kept up to date by `trackCase`. */
  private caseIndex: Map<string, TFile> | null = null;

  /**
   * The file at `path` or at the same path written with other upper/lower case letters. Obsidian never has two notes
   * whose names differ only in case (on no device), and Mac, Windows, iPhone and iPad cannot even store them; so for the
   * sync "test.md" and "Test.md" are the same place.
   */
  getFileByPathIgnoringCase(path: string): TFile | null {
    const exact = this.getFileByPath(path);
    if (exact) return exact;
    const key = normalizePath(path).toLowerCase();
    if (!this.caseIndex) this.rebuildCaseIndex();
    let hit = this.caseIndex?.get(key) ?? null;
    if (hit && this.app.vault.getAbstractFileByPath(hit.path) !== hit) {
      this.rebuildCaseIndex(); // moved or deleted without an event reaching us: look again
      hit = this.caseIndex?.get(key) ?? null;
    }
    return hit && hit.path.toLowerCase() === key ? hit : null;
  }

  /** Keeps the lookup of `getFileByPathIgnoringCase` current; fed with the vault's create/delete/rename events. */
  trackCase(type: "create" | "delete" | "rename", file: TFile, oldPath?: string): void {
    if (!this.caseIndex) return; // built on first use
    if (oldPath !== undefined || type === "delete") {
      const old = (oldPath ?? file.path).toLowerCase();
      if (this.caseIndex.get(old) === file) this.caseIndex.delete(old);
    }
    if (type !== "delete") this.caseIndex.set(file.path.toLowerCase(), file);
  }

  private rebuildCaseIndex(): void {
    const index = new Map<string, TFile>();
    for (const file of this.app.vault.getFiles()) index.set(file.path.toLowerCase(), file);
    this.caseIndex = index;
  }

  exists(path: string): boolean {
    return this.getFileByPath(path) !== null;
  }

  /** Whether anything (file or folder) is at `path` on disk - also files Obsidian does not index (dot-files, unknown extensions). */
  async existsOnDisk(path: string): Promise<boolean> {
    const normalized = normalizePath(path);
    if (!normalized || normalized === "/") return true;
    if (this.app.vault.getAbstractFileByPath(normalized)) return true;
    try {
      return await this.app.vault.adapter.exists(normalized);
    } catch {
      return true; // when in doubt, the file is still there - never turn an I/O hiccup into a delete
    }
  }

  getFolderByPath(path: string): TFolder | null {
    const folder = this.app.vault.getAbstractFileByPath(normalizePath(path));
    return folder instanceof TFolder ? folder : null;
  }

  /** Empty, non-hidden folders (never the vault root) - candidates for a folder marker. */
  listEmptyFolders(): TFolder[] {
    return this.app.vault
      .getAllLoadedFiles()
      .filter(
        (f): f is TFolder =>
          f instanceof TFolder && !f.isRoot() && f.children.length === 0 && !f.path.split("/").some((segment) => segment.startsWith(".")),
      );
  }

  /**
   * Creates the hidden folder marker file (see FOLDER_MARKER_FILENAME) - and with it the folder - if it isn't there
   * yet. Written through the raw adapter because Obsidian's vault never indexes dot-files. Having the marker
   * physically on disk also keeps `pruneEmptyParentFolders` from removing a folder that is meant to stay.
   */
  async writeMarker(markerPath: string): Promise<void> {
    assertInsideVault(markerPath);
    const normalized = normalizePath(markerPath);
    await this.ensureParentFolder(normalized);
    if (await this.app.vault.adapter.exists(normalized)) return;
    await this.app.vault.adapter.writeBinary(normalized, new ArrayBuffer(0));
  }

  async readBinary(file: TFile): Promise<Uint8Array> {
    const buffer = await this.app.vault.readBinary(file);
    return new Uint8Array(buffer);
  }

  async readBinaryByPath(path: string): Promise<Uint8Array | null> {
    const file = this.getFileByPath(path);
    if (!file) return null;
    return this.readBinary(file);
  }

  /** Creates or overwrites the file at `path` with `data`, creating parent folders as needed. */
  async writeBinary(path: string, data: Uint8Array): Promise<void> {
    assertInsideVault(path);
    const normalized = normalizePath(path);
    const existing = this.getFileByPath(normalized);
    const arrayBuffer = toArrayBuffer(data);
    if (existing) {
      await this.app.vault.modifyBinary(existing, arrayBuffer);
      return;
    }
    // Never written through to another file whose name differs only in upper/lower case: on Mac, Windows, iPhone and
    // iPad that is the same file on disk, and its content would be replaced without anybody noticing.
    const twin = this.getFileByPathIgnoringCase(normalized);
    if (twin) throw new Error(`Syncstone: "${normalized}" exists here as "${twin.path}" - not overwritten.`);
    await this.ensureParentFolder(normalized);
    try {
      await this.app.vault.createBinary(normalized, arrayBuffer);
    } catch (err) {
      // On mobile the vault index can lag behind the disk (or differ in
      // letter case), so the file exists on disk but `getFileByPath` missed
      // it. Overwrite it through the adapter instead of failing the sync.
      // The vault index picks the file up via its own file watcher, so it may
      // not be visible through `getFileByPath` yet - that is fine.
      if (!isAlreadyExistsError(err)) throw err;
      await this.app.vault.adapter.writeBinary(normalized, arrayBuffer);
    }
  }

  async deleteByPath(path: string): Promise<void> {
    assertInsideVault(path);
    const normalized = normalizePath(path);
    const file = this.getFileByPath(normalized);
    if (file) {
      // Hard delete via `vault.delete` (not `vault.trash`): the file is
      // already tombstoned server-side, so mirroring that as a real local
      // deletion - rather than moving it to Obsidian's local trash - keeps
      // both sides consistent instead of silently resurrecting it locally.
      await this.app.vault.delete(file);
    } else {
      // The file can be on disk without being a `TFile` in the vault index
      // (e.g. "Detect all file extensions" is off, so unknown extensions are
      // invisible to `vault`). Remove it through the adapter, otherwise it
      // lingers forever and keeps its folder alive.
      const adapter = this.app.vault.adapter;
      const stat = await adapter.stat(normalized);
      if (stat?.type === "file") await adapter.remove(normalized);
    }
    await this.pruneEmptyParentFolders(normalized);
  }

  /**
   * Moves the file at `oldPath` to `newPath`. Returns false when nothing was moved because something else already lives
   * at `newPath` (both stay untouched). The caller must then NOT treat the file at `newPath` as the moved one.
   * True when it was moved, or when there was nothing at `oldPath` to move.
   */
  async renamePath(oldPath: string, newPath: string): Promise<boolean> {
    assertInsideVault(oldPath);
    assertInsideVault(newPath);
    const normalizedOld = normalizePath(oldPath);
    const normalizedNew = normalizePath(newPath);
    if (normalizedOld === normalizedNew) return true;

    const file = this.getFileByPath(normalizedOld);
    if (!file) {
      // Same unindexed-file case as in `deleteByPath`.
      const adapter = this.app.vault.adapter;
      const stat = await adapter.stat(normalizedOld);
      if (stat?.type !== "file") return true;
      if (await this.isTakenBySomethingElse(normalizedOld, normalizedNew)) return false;
      await this.ensureParentFolder(normalizedNew);
      await adapter.rename(normalizedOld, normalizedNew);
      await this.pruneEmptyParentFolders(normalizedOld);
      return true;
    }

    if (await this.isTakenBySomethingElse(normalizedOld, normalizedNew)) return false;
    await this.ensureParentFolder(normalizedNew);
    try {
      await this.app.vault.rename(file, normalizedNew);
    } catch (err) {
      if (!isAlreadyExistsError(err)) throw err;
      console.warn(`Syncstone: renaming "${normalizedOld}" to "${normalizedNew}" skipped - the target exists already.`);
      return false;
    }
    await this.pruneEmptyParentFolders(normalizedOld);
    return true;
  }

  /** Something other than the file itself sits at `target` (a case-only rename on a case-insensitive disk is fine). */
  private async isTakenBySomethingElse(source: string, target: string): Promise<boolean> {
    if (source.toLowerCase() === target.toLowerCase()) return false;
    return this.existsOnDisk(target);
  }

  /**
   * Only files are synced, never folders - so when another device deletes or
   * moves the last file out of a folder, the (now empty) folder would stay
   * behind here. Walks up from `path`'s parent and removes each folder that is
   * empty on disk, stopping at the first non-empty one (or the vault root).
   * Best effort: a failure here must never fail the sync itself.
   */
  private async pruneEmptyParentFolders(path: string): Promise<void> {
    if (isExternalPath(path)) return;
    const adapter = this.app.vault.adapter;
    let folderPath = parentFolderOf(path);
    while (folderPath) {
      try {
        if (await adapter.exists(folderPath)) {
          const listing = await adapter.list(folderPath);
          // Obsidian never shows these, so a folder holding nothing else looks empty to the user (and to the empty-folder
          // sync) - but it would not count as empty here and would be left behind.
          const junk = listing.files.filter((file) => OS_JUNK_FILES.has(file.slice(file.lastIndexOf("/") + 1).toLowerCase()));
          if (listing.files.length > junk.length || listing.folders.length > 0) return;
          for (const file of junk) await adapter.remove(file);
          const folder = this.app.vault.getAbstractFileByPath(folderPath);
          try {
            if (folder instanceof TFolder) await this.app.vault.delete(folder, true);
            else await adapter.rmdir(folderPath, false);
          } catch (err) {
            // The vault index can lag behind the disk (mobile) and still list a child that is already gone, which makes
            // `vault.delete` refuse. The folder is verified empty on disk above, so remove it there directly - otherwise
            // it stays behind, and the next full sync would even give it a marker and bring it back everywhere.
            if (await adapter.exists(folderPath)) {
              console.warn(`Syncstone: could not delete folder "${folderPath}" through the vault, removing it directly`, err);
              await adapter.rmdir(folderPath, false);
            }
          }
        }
      } catch (err) {
        console.warn(`Syncstone: could not remove empty folder "${folderPath}"`, err);
        return;
      }
      folderPath = parentFolderOf(folderPath);
    }
  }

  /** Removes the folders above `path` that are empty now - for a file that was already gone, `deleteByPath` never gets that far. */
  async pruneEmptyParents(path: string): Promise<void> {
    await this.pruneEmptyParentFolders(normalizePath(path));
  }

  getMtime(file: TFile): number {
    return file.stat.mtime;
  }

  private async ensureParentFolder(path: string): Promise<void> {
    const lastSlash = path.lastIndexOf("/");
    if (lastSlash <= 0) return;
    const folderPath = path.slice(0, lastSlash);
    if (this.app.vault.getAbstractFileByPath(folderPath)) return;
    try {
      await this.app.vault.createFolder(folderPath);
    } catch (err) {
      // Ignore "folder already exists" races (e.g. two files landing in a
      // brand-new folder concurrently, or - on mobile - a folder that is on
      // disk but not yet / differently-cased in the vault index); rethrow
      // anything else.
      if (this.app.vault.getAbstractFileByPath(folderPath)) return;
      if (isAlreadyExistsError(err) || (await this.app.vault.adapter.exists(folderPath))) return;
      throw err;
    }
  }
}

/** Files the operating system drops into folders on its own (lower case, compared case-insensitively). */
const OS_JUNK_FILES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

/** `"a/b/c.md"` -> `"a/b"`; `""` for a top-level path. */
function parentFolderOf(path: string): string {
  const lastSlash = path.lastIndexOf("/");
  return lastSlash <= 0 ? "" : path.slice(0, lastSlash);
}

function isAlreadyExistsError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /already exists/i.test(message);
}
