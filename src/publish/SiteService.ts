import { TFile, TFolder, type App } from "obsidian";
import {
  isMarkdownPath,
  isPathInSite,
  newSiteConfig,
  openSiteJson,
  planSite,
  publicSiteUrl,
  renameSiteRules,
  selectSiteNotes,
  siteFolderState,
  siteImageMime,
  sitePageId,
  sitePendingChanges,
  toBase64,
  uploadSite,
  type PublishOptions,
  type SiteConfig,
  type SiteItem,
  type SiteManifest,
  type SitePendingChanges,
  type SitePlan,
  type SiteSourceFile,
} from "@websync/shared";
import { t } from "../i18n/index.js";
import type { CryptoService } from "../sync/CryptoService.js";
import type { LocalIndex, LocalIndexRecord } from "../sync/LocalIndex.js";
import type { RemoteApiClient } from "../sync/RemoteApiClient.js";

export interface SiteEntry {
  item: SiteItem;
  config: SiteConfig;
}

export interface SiteDeps {
  app: App;
  remote: RemoteApiClient;
  crypto: CryptoService;
  localIndex: LocalIndex;
  vaultId: string;
  /** Address of the web app the link points to (`<web>/s/<id>#<key>`). */
  webBase: () => string | null;
}

/**
 * Websites of the vault: chosen folders and notes published as a site behind one link. The same format and the same
 * builder as the web app (shared `siteBuild`), so a site can be edited and published from either. Pages are identified by
 * the synced file id, so only notes that were synced at least once can go online. Only the owner of the vault can publish.
 */
export class SiteService {
  readonly sites = new Map<string, SiteEntry>();
  private loaded = false;
  private loading: Promise<void> | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly deps: SiteDeps) {}

  get ready(): boolean {
    return this.loaded;
  }

  get vaultId(): string {
    return this.deps.vaultId;
  }

  /** Called after every change to the list or to a site's settings; returns the function that stops it. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  /** Loads the list once (again with `force`). */
  load(force = false): Promise<void> {
    if (this.loaded && !force) return Promise.resolve();
    if (!this.loading) {
      this.loading = (async () => {
        const list = await this.deps.remote.listSites(this.deps.vaultId);
        const next = new Map<string, SiteEntry>();
        for (const item of list) {
          try {
            next.set(item.id, { item, config: await this.deps.crypto.openSiteConfig(item.config) });
          } catch {
            /* settings that cannot be opened (another key): left out */
          }
        }
        this.sites.clear();
        for (const [id, entry] of next) this.sites.set(id, entry);
        this.loaded = true;
        this.emit();
      })().finally(() => (this.loading = null));
    }
    return this.loading;
  }

  async create(title: string, include: string[]): Promise<string> {
    const config = newSiteConfig(title, include);
    const item = await this.deps.remote.createSite(this.deps.vaultId, await this.deps.crypto.sealSiteConfig(config));
    this.sites.set(item.id, { item, config });
    this.emit();
    return item.id;
  }

  /** Saves changed settings. A new title, start page or appearance marks a published site as not up to date. */
  async saveConfig(siteId: string, config: SiteConfig): Promise<void> {
    const entry = this.sites.get(siteId);
    if (!entry) return;
    const settingsChanged =
      entry.item.publishedAt !== null &&
      (config.title !== entry.config.title || config.home !== entry.config.home || JSON.stringify(config.options) !== JSON.stringify(entry.config.options));
    const next: SiteConfig = { ...config, dirty: config.dirty || settingsChanged };
    this.sites.set(siteId, { ...entry, config: next });
    this.emit();
    try {
      const item = await this.deps.remote.updateSite(this.deps.vaultId, siteId, { config: await this.deps.crypto.sealSiteConfig(next) });
      const current = this.sites.get(siteId);
      if (current) this.sites.set(siteId, { item, config: current.config });
    } catch (err) {
      this.sites.set(siteId, entry);
      this.emit();
      throw err;
    }
  }

  async updateOptions(siteId: string, options: PublishOptions): Promise<void> {
    const item = await this.deps.remote.updateSite(this.deps.vaultId, siteId, options);
    const entry = this.sites.get(siteId);
    if (entry) this.sites.set(siteId, { ...entry, item });
    this.emit();
  }

  async remove(siteId: string): Promise<void> {
    await this.deps.remote.deleteSite(this.deps.vaultId, siteId);
    this.sites.delete(siteId);
    this.emit();
  }

  /** The website's link, optionally straight to the page of one note. */
  async link(siteId: string, fileId?: string): Promise<string> {
    const base = this.deps.webBase();
    if (!base) throw new Error(t("p.pub.noWeb"));
    const keys = await this.deps.crypto.siteKeys(siteId);
    return publicSiteUrl(base, siteId, keys.raw, fileId ? await sitePageId(keys, fileId) : undefined);
  }

  /** The synced file id of a path, or null for a file that was never synced. */
  async fileIdOf(path: string): Promise<string | null> {
    return (await this.deps.localIndex.getByPath(path))?.fileId ?? null;
  }

  /** Paths of the vault's folders (for selection rules that no longer match anything). */
  folders(): string[] {
    return this.deps.app.vault
      .getAllLoadedFiles()
      .filter((f): f is TFolder => f instanceof TFolder && !f.isRoot())
      .map((f) => f.path);
  }

  /** Every synced file with the content hash it had at its last sync (nothing is read; for what is pending). */
  async indexedFiles(): Promise<Array<{ file: TFile; record: LocalIndexRecord; source: SiteSourceFile }>> {
    const records = new Map((await this.deps.localIndex.getAll()).map((r) => [r.localPath, r] as const));
    const out: Array<{ file: TFile; record: LocalIndexRecord; source: SiteSourceFile }> = [];
    for (const file of this.deps.app.vault.getFiles()) {
      const record = records.get(file.path);
      if (!record) continue;
      out.push({ file, record, source: { id: record.fileId, path: file.path, hash: record.lastContentHashBlinded, size: file.stat.size } });
    }
    return out;
  }

  /** What changed since the last publish, by the hashes of the last sync. */
  async pending(siteId: string): Promise<SitePendingChanges | null> {
    const entry = this.sites.get(siteId);
    if (!entry) return null;
    return sitePendingChanges(entry.config, (await this.indexedFiles()).map((f) => f.source));
  }

  /** The websites a note or folder belongs to (a folder: when at least one note in it is on the site). */
  sitesContaining(path: string, folder: boolean): string[] {
    const out: string[] = [];
    const notes = folder
      ? this.deps.app.vault
          .getMarkdownFiles()
          .filter((f) => f.path.startsWith(`${path}/`))
          .map((f) => f.path)
      : [];
    for (const [id, { config }] of this.sites) {
      if (folder ? siteFolderState(config, path, notes) !== "none" : isMarkdownPath(path) && isPathInSite(config, path)) out.push(id);
    }
    return out;
  }

  /**
   * Plans the next version: the notes and images that are used get their hash from what they hold now (read only when
   * the file changed since it was last synced or checked), the others keep the hash of the last sync.
   */
  async plan(siteId: string, onProgress?: (done: number, total: number) => void): Promise<SitePlan> {
    const entry = this.sites.get(siteId);
    if (!entry) throw new Error(t("p.site.err.notFound"));
    const { app, crypto, remote, vaultId } = this.deps;
    const keys = await crypto.siteKeys(siteId);
    let previous: SiteManifest | null = null;
    if (entry.item.publishedAt) {
      try {
        previous = await openSiteJson<SiteManifest>(keys, await remote.getSiteManifest(vaultId, siteId));
      } catch {
        previous = null; // everything is built again; nothing is lost
      }
    }

    const indexed = await this.indexedFiles();
    const selected = new Set(selectSiteNotes(entry.config, indexed.map((f) => f.source)).map((f) => f.path));
    const texts = new Map<string, string>();
    const decoder = new TextDecoder();
    const files: SiteSourceFile[] = [];
    const byPath = new Map<string, TFile>();
    for (const { file, record, source } of indexed) {
      byPath.set(file.path, file);
      const used = selected.has(file.path) || siteImageMime(file.path) !== null;
      const stamp = record.localStamp;
      const unchanged = stamp && stamp.size === file.stat.size && stamp.mtime === file.stat.mtime && stamp.hash === record.lastContentHashBlinded;
      if (!used || unchanged) {
        files.push(source);
        continue;
      }
      const bytes = new Uint8Array(await app.vault.readBinary(file));
      const hash = toBase64(await crypto.hashContent(bytes));
      if (selected.has(file.path)) texts.set(file.path, decoder.decode(bytes));
      files.push({ ...source, hash, size: bytes.byteLength });
    }

    const fileOf = (path: string): TFile => {
      const file = byPath.get(path);
      if (!file || !(app.vault.getAbstractFileByPath(path) instanceof TFile)) throw new Error(t("p.site.err.fileGone", { path }));
      return file;
    };
    return planSite(
      keys,
      entry.config,
      {
        files,
        readText: async (f) => texts.get(f.path) ?? app.vault.cachedRead(fileOf(f.path)),
        readBytes: async (f) => new Uint8Array(await app.vault.readBinary(fileOf(f.path))),
      },
      previous,
      { onProgress },
    );
  }

  /** Uploads what the plan needs and puts it online; the settings remember what went online. */
  async publish(siteId: string, plan: SitePlan, onProgress?: (done: number, total: number) => void): Promise<void> {
    const entry = this.sites.get(siteId);
    if (!entry) throw new Error(t("p.site.err.notFound"));
    const { crypto, remote, vaultId } = this.deps;
    const keys = await crypto.siteKeys(siteId);
    const config: SiteConfig = { ...entry.config, published: plan.published, dirty: false };
    let committed: SiteItem | null = null;
    await uploadSite(
      keys,
      plan,
      {
        missing: (ids) => remote.missingSiteBlobs(vaultId, siteId, ids),
        upload: (id, sealed) => remote.uploadSiteBlob(vaultId, siteId, id, sealed),
        commit: async (manifest, blobs) => {
          committed = await remote.commitSite(vaultId, siteId, toBase64(manifest), blobs, await crypto.sealSiteConfig(config));
        },
      },
      onProgress,
    );
    if (committed) this.sites.set(siteId, { item: committed, config });
    this.emit();
  }

  /** Keeps the websites' rules on a file or folder that was renamed or moved. */
  async followRename(oldPath: string, newPath: string): Promise<void> {
    if (!this.loaded) return;
    for (const [siteId, entry] of this.sites) {
      const moved = renameSiteRules(entry.config, oldPath, newPath);
      if (moved) await this.saveConfig(siteId, moved).catch(() => undefined);
    }
  }
}
