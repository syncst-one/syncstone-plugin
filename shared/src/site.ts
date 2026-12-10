import { decryptBytes, encryptBytes, fromBase64, packBlob, toBase64, unpackBlob } from "./crypto";
import { fromBase64Url, toBase64Url } from "./publish";

/**
 * Websites: a selection of notes (whole folders or single notes) published as a read-only site with navigation, search
 * and working links between its pages.
 *
 * Like a single published note, a site is end-to-end encrypted. One key per site, derived from the vault (so every device
 * of the owner rebuilds the same link), travels only in the #fragment of the link. Under it the server stores:
 *  - the manifest: title, page tree, which page links to which, the ids of all other blobs;
 *  - one blob per page (its Markdown), one per image and a few search chunks (plain text of the pages).
 * Blob ids are MACs under the site key, so the server can tell "already have it" without learning anything about the
 * content. The page ids that appear in links are MACs of the file id: stable across renames and edits.
 *
 * The selection (which folders and notes belong to the site) is a separate small record, encrypted with the vault key,
 * because only the owner's devices need it, never the readers.
 */

export const SITE_FORMAT_VERSION = 1;

export interface SiteOptions {
  /** Search box over all pages. */
  search: boolean;
  /** "Linked from" list under every page. */
  backlinks: boolean;
  /** Table of contents of the page (its headings). */
  toc: boolean;
  /** Folder tree to navigate. */
  tree: boolean;
  /** Graph of the pages and the links between them. */
  graph: boolean;
}

export const DEFAULT_SITE_OPTIONS: SiteOptions = { search: true, backlinks: true, toc: true, tree: true, graph: true };

/**
 * What the last publish put online, by file id: its path and blinded content hash. `x` marks a note that was left out
 * because of `publish: false`, `a` an image that went along with a page.
 */
export interface SitePublishedFile {
  p: string;
  h: string;
  x?: 1;
  a?: 1;
}

/** The owner's settings of a site (encrypted with the vault key). */
export interface SiteConfig {
  v: 1;
  title: string;
  /** Vault paths of folders ("" = the whole vault) and notes that belong to the site... */
  include: string[];
  /** ...and of folders and notes inside them that do not. The most specific rule wins. */
  exclude: string[];
  /** Vault path of the start page; null picks one by itself (a note called index, home, start or readme, else an overview). */
  home: string | null;
  options: SiteOptions;
  /** State of the last publish (empty before the first one). */
  published: Record<string, SitePublishedFile>;
  /** Title, start page or options changed since the last publish. */
  dirty?: boolean;
}

export function newSiteConfig(title: string, include: string[] = []): SiteConfig {
  return { v: 1, title, include: [...include], exclude: [], home: null, options: { ...DEFAULT_SITE_OPTIONS }, published: {} };
}

/** One page in the manifest. */
export interface SitePageEntry {
  /** Page id, as it appears in links (`#<key>/<id>`). */
  id: string;
  /** Path below the site's root folder, e.g. "Recipes/Lasagne.md". */
  path: string;
  title: string;
  /** Blob with the page's Markdown. */
  blob: string;
  /** Length of the Markdown in bytes. */
  size: number;
  /**
   * Every link and embed target the page contains, as written, and what it points to: `p:<page id>` (a page of this
   * site), `a:<blob id>` (an image that came along) or null (a note or file that is not part of the site).
   */
  refs: Record<string, string | null>;
}

export interface SiteAssetEntry {
  name: string;
  mime: string;
  size: number;
}

export interface SiteManifest {
  v: 1;
  title: string;
  /** Page id of the start page, or null for the generated overview. */
  home: string | null;
  options: SiteOptions;
  publishedAt: string;
  pages: SitePageEntry[];
  /** Images by blob id. */
  assets: Record<string, SiteAssetEntry>;
  /** Blob ids of the search chunks (empty when search is off). */
  search: string[];
}

export interface SitePageBlob {
  v: 1;
  markdown: string;
}

export interface SiteSearchChunk {
  v: 1;
  /** [page id, plain text]. */
  pages: Array<[string, string]>;
}

// --- Keys and ids ---

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface SiteKeys {
  /** The 32 bytes from the link. */
  raw: Uint8Array;
  aesKey: CryptoKey;
  macKey: CryptoKey;
}

function buffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** 32 key bytes for one site: HMAC of the site id under the vault's HMAC key. Stable, so every device builds the same link. */
export async function deriveSiteKey(hmacKey: CryptoKey, siteId: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, textEncoder.encode(`syncstone-site-v1:${siteId}`)));
}

/** The two working keys behind the link's key bytes: one to encrypt, one to name blobs and pages. */
export async function importSiteKeys(raw: Uint8Array): Promise<SiteKeys> {
  if (raw.length !== 32) throw new Error("A site key has 32 bytes");
  const hkdf = await crypto.subtle.importKey("raw", buffer(raw), "HKDF", false, ["deriveKey"]);
  const aesKey = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: textEncoder.encode("syncstone-site-aes-v1") },
    hkdf,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  const macKey = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: textEncoder.encode("syncstone-site-mac-v1") },
    hkdf,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
  return { raw, aesKey, macKey };
}

async function mac(keys: SiteKeys, text: string, bytes: number): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", keys.macKey, textEncoder.encode(text)));
  return toBase64Url(sig.subarray(0, bytes));
}

/** Page id of a note: stable for the life of the file (renames and edits keep it). 12 characters. */
export function sitePageId(keys: SiteKeys, fileId: string): Promise<string> {
  return mac(keys, `page-id\n${fileId}`, 9);
}

/** Blob id of a page's Markdown at one content version. 22 characters, like every blob id. */
export function sitePageBlobId(keys: SiteKeys, fileId: string, contentHash: string): Promise<string> {
  return mac(keys, `page-v${SITE_FORMAT_VERSION}\n${fileId}\n${contentHash}`, 16);
}

/** Blob id of an image at one content version. */
export function siteAssetBlobId(keys: SiteKeys, fileId: string, contentHash: string): Promise<string> {
  return mac(keys, `asset-v${SITE_FORMAT_VERSION}\n${fileId}\n${contentHash}`, 16);
}

/** Blob id of a search chunk: follows from the page blobs it covers, so an unchanged chunk keeps its id. */
export function siteChunkBlobId(keys: SiteKeys, pageBlobIds: string[]): Promise<string> {
  return mac(keys, `search-v${SITE_FORMAT_VERSION}\n${[...pageBlobIds].sort().join("\n")}`, 16);
}

/** Pattern of a blob id (server-side check). */
export const SITE_BLOB_ID_RE = /^[A-Za-z0-9_-]{22}$/;
/** Pattern of a site id. */
export const SITE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

/** `iv || ciphertext` of raw bytes under the site key. */
export async function sealSiteBytes(keys: SiteKeys, bytes: Uint8Array): Promise<Uint8Array> {
  return packBlob(await encryptBytes(keys.aesKey, bytes));
}

export async function openSiteBytes(keys: SiteKeys, blob: Uint8Array): Promise<Uint8Array> {
  const { ciphertext, iv } = unpackBlob(blob);
  return decryptBytes(keys.aesKey, ciphertext, iv);
}

export async function sealSiteJson(keys: SiteKeys, value: unknown): Promise<Uint8Array> {
  return sealSiteBytes(keys, textEncoder.encode(JSON.stringify(value)));
}

/** Opens a manifest, page or search chunk; throws when the key is wrong, the data was altered or the format is unknown. */
export async function openSiteJson<T extends { v: number }>(keys: SiteKeys, blob: Uint8Array): Promise<T> {
  const parsed = JSON.parse(textDecoder.decode(await openSiteBytes(keys, blob))) as T;
  if (!parsed || parsed.v !== SITE_FORMAT_VERSION) throw new Error("Unsupported site format");
  return parsed;
}

/** The owner's settings, encrypted with the vault's AES key; base64 for the API. */
export async function sealSiteConfig(vaultAesKey: CryptoKey, config: SiteConfig): Promise<string> {
  return toBase64(packBlob(await encryptBytes(vaultAesKey, textEncoder.encode(JSON.stringify(config)))));
}

export async function openSiteConfig(vaultAesKey: CryptoKey, base64: string): Promise<SiteConfig> {
  const { ciphertext, iv } = unpackBlob(fromBase64(base64));
  const parsed = JSON.parse(textDecoder.decode(await decryptBytes(vaultAesKey, ciphertext, iv))) as Partial<SiteConfig>;
  return {
    v: 1,
    title: String(parsed.title ?? ""),
    include: Array.isArray(parsed.include) ? parsed.include.map(String) : [],
    exclude: Array.isArray(parsed.exclude) ? parsed.exclude.map(String) : [],
    home: typeof parsed.home === "string" ? parsed.home : null,
    options: { ...DEFAULT_SITE_OPTIONS, ...(parsed.options ?? {}) },
    published: parsed.published && typeof parsed.published === "object" ? parsed.published : {},
    dirty: parsed.dirty === true,
  };
}

// --- Links ---

/** The shareable address: `<web>/s/<site id>#<key>`, optionally straight to one page (and a heading on it). */
export function publicSiteUrl(webBase: string, siteId: string, keyBytes: Uint8Array, pageId?: string, heading?: string): string {
  let url = `${webBase.replace(/\/+$/, "")}/s/${siteId}#${toBase64Url(keyBytes)}`;
  if (pageId) url += `/${pageId}`;
  if (pageId && heading) url += `/${encodeURIComponent(heading)}`;
  return url;
}

/** Splits the fragment of a site address (without the leading "#") into key, page and heading. */
export function parseSiteFragment(fragment: string): { key: Uint8Array; pageId: string | null; heading: string | null } | null {
  const [keyPart, pageId, heading] = fragment.replace(/^#/, "").split("/");
  try {
    const key = fromBase64Url(keyPart ?? "");
    if (key.length !== 32) return null;
    let decodedHeading: string | null = null;
    if (heading) {
      try {
        decodedHeading = decodeURIComponent(heading);
      } catch {
        decodedHeading = heading;
      }
    }
    return { key, pageId: pageId || null, heading: decodedHeading };
  } catch {
    return null;
  }
}
