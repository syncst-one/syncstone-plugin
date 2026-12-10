import { SITE_MAX_BLOB_BYTES, SITE_MAX_MANIFEST_BYTES, SITE_MAX_PAGES } from "./dto";
import {
  SITE_FORMAT_VERSION,
  type SiteConfig,
  type SiteKeys,
  type SiteManifest,
  type SitePageBlob,
  type SitePageEntry,
  type SitePublishedFile,
  type SiteSearchChunk,
  sealSiteBytes,
  sealSiteJson,
  siteAssetBlobId,
  siteChunkBlobId,
  sitePageBlobId,
  sitePageId,
} from "./site";
import { isSiteCandidate, selectSiteNotes } from "./siteSelection";
import { buildLinkIndex, isMarkedPrivate, linkTargets, noteTitle, plainTextOf, publishableMarkdown, resolveLinkTarget, siteImageMime } from "./siteText";

/**
 * Plans a new version of a website: which pages, images and search chunks it has, what changed since the version online,
 * and how to produce each encrypted blob. Only notes that are new or changed are read; everything else is taken over
 * from the manifest that is online. Used by the web app and the plugin alike, so both publish exactly the same site.
 */

/** A file of the vault as the publishing device knows it. `hash` is the blinded content hash the sync uses. */
export interface SiteSourceFile {
  id: string;
  path: string;
  hash: string;
  size: number;
}

export interface SiteSource {
  /** Every live file of the vault (links resolve against all of them, also those outside the site). */
  files: SiteSourceFile[];
  readText(file: SiteSourceFile): Promise<string>;
  readBytes(file: SiteSourceFile): Promise<Uint8Array>;
}

export type SiteChangeKind = "added" | "changed" | "moved" | "removed";

export interface SiteChange {
  kind: SiteChangeKind;
  /** Path of the page below the site's root (the old one for a removed page). */
  path: string;
  /** Former path of a moved page. */
  from?: string;
}

export interface SitePlan {
  manifest: SiteManifest;
  /** Every blob the manifest uses, with a function that produces its encrypted bytes (only called for missing ones). */
  blobs: Map<string, () => Promise<Uint8Array>>;
  changes: SiteChange[];
  /** Images that go online for the first time / are no longer used. */
  imagesAdded: number;
  imagesRemoved: number;
  /** State to store with the settings once this version is online. */
  published: Record<string, SitePublishedFile>;
  /** Vault paths of selected notes left out because of `publish: false`. */
  privateNotes: string[];
  /** Vault paths of images that are too large to go along. */
  largeImages: string[];
  /** Plain size of all pages and images (the encrypted total is a little larger). */
  bytes: number;
}

export class SiteTooManyPagesError extends Error {
  constructor(readonly pages: number) {
    super(`A site can have at most ${SITE_MAX_PAGES} pages (the selection has ${pages}).`);
    this.name = "SiteTooManyPagesError";
  }
}

/** Search chunks a site is split into, so a change to one page only uploads one chunk again. */
const SEARCH_BUCKETS = 16;
/** Start pages by name, in this order, when the owner did not choose one. */
const HOME_NAMES = ["index", "home", "start", "startseite", "readme"];

const textEncoder = new TextEncoder();

/** Runs `fn` over `items` with at most `limit` running at once. */
async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function commonFolder(paths: string[]): string {
  if (paths.length === 0) return "";
  let parts = paths[0].split("/").slice(0, -1);
  for (const path of paths.slice(1)) {
    const other = path.split("/").slice(0, -1);
    let i = 0;
    while (i < parts.length && i < other.length && parts[i] === other[i]) i++;
    parts = parts.slice(0, i);
    if (parts.length === 0) break;
  }
  return parts.join("/");
}

function compareNatural(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

function bucketOf(pageId: string): number {
  let h = 0;
  for (let i = 0; i < pageId.length; i++) h = (h * 31 + pageId.charCodeAt(i)) >>> 0;
  return h % SEARCH_BUCKETS;
}

export interface PlanSiteOptions {
  now?: Date;
  /** How many notes are read at the same time. */
  concurrency?: number;
  onProgress?: (done: number, total: number) => void;
}

export async function planSite(keys: SiteKeys, config: SiteConfig, source: SiteSource, previous: SiteManifest | null, options: PlanSiteOptions = {}): Promise<SitePlan> {
  const files = source.files.filter((f) => isSiteCandidate(f.path));
  const selected = selectSiteNotes(config, files).sort((a, b) => compareNatural(a.path, b.path));
  if (selected.length > SITE_MAX_PAGES) throw new SiteTooManyPagesError(selected.length);

  const previousPages = new Map((previous?.pages ?? []).map((p) => [p.id, p] as const));
  const blobs = new Map<string, () => Promise<Uint8Array>>();
  const published: Record<string, SitePublishedFile> = {};
  const privateNotes: string[] = [];
  /** Markdown of the pages read in this run (reused for the search chunks). */
  const markdownOf = new Map<string, string>();

  interface Draft {
    file: SiteSourceFile;
    id: string;
    blob: string;
    size: number;
    targets: string[];
  }

  let done = 0;
  const drafts = (
    await pool(selected, options.concurrency ?? 6, async (file): Promise<Draft | null> => {
      const id = await sitePageId(keys, file.id);
      const blob = await sitePageBlobId(keys, file.id, file.hash);
      const before = previousPages.get(id);
      let draft: Draft | null;
      if (before && before.blob === blob) {
        draft = { file, id, blob, size: before.size, targets: Object.keys(before.refs) };
      } else {
        const text = await source.readText(file);
        if (isMarkedPrivate(text)) {
          privateNotes.push(file.path);
          published[file.id] = { p: file.path, h: file.hash, x: 1 };
          draft = null;
        } else {
          const markdown = publishableMarkdown(text);
          markdownOf.set(file.id, markdown);
          const page: SitePageBlob = { v: SITE_FORMAT_VERSION, markdown };
          blobs.set(blob, () => sealSiteJson(keys, page));
          draft = { file, id, blob, size: textEncoder.encode(markdown).length, targets: linkTargets(markdown) };
        }
      }
      options.onProgress?.(++done, selected.length);
      return draft;
    })
  ).filter((d): d is Draft => d !== null);

  // Pages kept from the version online are normally on the server already; should one be missing it is built again.
  const pageByFile = new Map(drafts.map((d) => [d.file.id, d] as const));
  for (const d of drafts) {
    if (!blobs.has(d.blob)) {
      blobs.set(d.blob, async () => sealSiteJson(keys, { v: SITE_FORMAT_VERSION, markdown: publishableMarkdown(await source.readText(d.file)) } satisfies SitePageBlob));
    }
    published[d.file.id] = { p: d.file.path, h: d.file.hash };
  }

  // Links resolve against the whole vault, the way they do there; only targets that are pages or images of the site stay links.
  const index = buildLinkIndex(files);
  const root = commonFolder(drafts.map((d) => d.file.path));
  const assets: SiteManifest["assets"] = {};
  const largeImages = new Set<string>();
  let bytes = 0;
  const pages: SitePageEntry[] = [];
  for (const d of drafts) {
    const refs: Record<string, string | null> = {};
    for (const target of d.targets) {
      const file = resolveLinkTarget(index, target, d.file.path);
      if (!file) {
        refs[target] = null;
        continue;
      }
      const page = pageByFile.get(file.id);
      if (page) {
        refs[target] = `p:${page.id}`;
        continue;
      }
      const mime = siteImageMime(file.path);
      // An image larger than a blob may be (minus iv and tag) stays out; the page shows its name.
      if (!mime || file.size + 28 > SITE_MAX_BLOB_BYTES) {
        if (mime) largeImages.add(file.path);
        refs[target] = null;
        continue;
      }
      const blob = await siteAssetBlobId(keys, file.id, file.hash);
      refs[target] = `a:${blob}`;
      if (!assets[blob]) {
        assets[blob] = { name: file.path.slice(file.path.lastIndexOf("/") + 1), mime, size: file.size };
        blobs.set(blob, async () => sealSiteBytes(keys, await source.readBytes(file)));
        published[file.id] = { p: file.path, h: file.hash, a: 1 };
        bytes += file.size;
      }
    }
    bytes += d.size;
    pages.push({ id: d.id, path: root ? d.file.path.slice(root.length + 1) : d.file.path, title: noteTitle(d.file.path), blob: d.blob, size: d.size, refs });
  }

  // Search: the plain text of the pages in a few chunks; a chunk whose pages did not change keeps its blob.
  const search: string[] = [];
  if (config.options.search && drafts.length > 0) {
    const buckets = new Map<number, Draft[]>();
    for (const d of drafts) {
      const b = bucketOf(d.id);
      const list = buckets.get(b);
      if (list) list.push(d);
      else buckets.set(b, [d]);
    }
    for (const [, members] of [...buckets.entries()].sort((a, b) => a[0] - b[0])) {
      const chunkId = await siteChunkBlobId(keys, members.map((m) => m.blob));
      search.push(chunkId);
      blobs.set(chunkId, async () => {
        const chunk: SiteSearchChunk = { v: SITE_FORMAT_VERSION, pages: [] };
        for (const m of members) {
          const markdown = markdownOf.get(m.file.id) ?? publishableMarkdown(await source.readText(m.file));
          chunk.pages.push([m.id, plainTextOf(markdown)]);
        }
        return sealSiteJson(keys, chunk);
      });
    }
  }

  // Start page: the chosen one if it is part of the site, else a note named like a start page (the shallowest), else none.
  let home: string | null = null;
  if (config.home) home = drafts.find((d) => d.file.path === config.home)?.id ?? null;
  if (!home) {
    const candidates = drafts
      .map((d) => ({ d, rank: HOME_NAMES.indexOf(noteTitle(d.file.path).toLowerCase()) }))
      .filter((c) => c.rank !== -1)
      .sort((a, b) => a.d.file.path.split("/").length - b.d.file.path.split("/").length || a.rank - b.rank);
    home = candidates[0]?.d.id ?? null;
  }

  const manifest: SiteManifest = {
    v: SITE_FORMAT_VERSION,
    title: config.title,
    home,
    options: { ...config.options },
    publishedAt: (options.now ?? new Date()).toISOString(),
    pages,
    assets,
    search,
  };

  const changes: SiteChange[] = [];
  const nowIds = new Set<string>();
  for (const page of pages) {
    nowIds.add(page.id);
    const before = previousPages.get(page.id);
    if (!before) changes.push({ kind: "added", path: page.path });
    else if (before.blob !== page.blob) changes.push({ kind: "changed", path: page.path, ...(before.path !== page.path ? { from: before.path } : {}) });
    else if (before.path !== page.path) changes.push({ kind: "moved", path: page.path, from: before.path });
  }
  for (const before of previous?.pages ?? []) if (!nowIds.has(before.id)) changes.push({ kind: "removed", path: before.path });
  const previousAssets = new Set(Object.keys(previous?.assets ?? {}));
  const imagesAdded = Object.keys(assets).filter((id) => !previousAssets.has(id)).length;
  const imagesRemoved = [...previousAssets].filter((id) => !assets[id]).length;

  return { manifest, blobs, changes, imagesAdded, imagesRemoved, published, privateNotes, largeImages: [...largeImages], bytes };
}

/** How the publishing device talks to the server; implemented by the web app and the plugin. */
export interface SiteTransport {
  missing(ids: string[]): Promise<string[]>;
  upload(id: string, sealed: Uint8Array): Promise<void>;
  commit(manifest: Uint8Array, blobIds: string[]): Promise<void>;
}

export class SiteManifestTooLargeError extends Error {
  constructor() {
    super("The site's index is too large. Publish fewer notes.");
    this.name = "SiteManifestTooLargeError";
  }
}

/** Uploads what the server lacks, then puts the new manifest online. `onProgress` counts the blobs uploaded. */
export async function uploadSite(keys: SiteKeys, plan: SitePlan, transport: SiteTransport, onProgress?: (done: number, total: number) => void): Promise<{ uploaded: number }> {
  const sealedManifest = await sealSiteJson(keys, plan.manifest);
  if (sealedManifest.length > SITE_MAX_MANIFEST_BYTES) throw new SiteManifestTooLargeError();
  const ids = [...plan.blobs.keys()];
  const missing = ids.length ? await transport.missing(ids) : [];
  let done = 0;
  onProgress?.(0, missing.length);
  await pool(missing, 3, async (id) => {
    const produce = plan.blobs.get(id);
    if (!produce) return;
    await transport.upload(id, await produce());
    onProgress?.(++done, missing.length);
  });
  await transport.commit(sealedManifest, ids);
  return { uploaded: missing.length };
}
