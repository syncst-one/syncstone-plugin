import { describe, expect, it } from "vitest";
import { deriveKeysFromRootBits, generateSalt, toBase64 } from "./crypto";
import {
  deriveSiteKey,
  importSiteKeys,
  newSiteConfig,
  openSiteBytes,
  openSiteConfig,
  openSiteJson,
  parseSiteFragment,
  publicSiteUrl,
  sealSiteConfig,
  sitePageId,
  type SiteManifest,
  type SitePageBlob,
  type SiteSearchChunk,
} from "./site";
import { missingSitePaths, renameSiteRules, setSiteSelection, siteFolderState, sitePendingChanges, siteRuleOf } from "./siteSelection";
import { buildLinkIndex, headingSlug, isMarkedPrivate, linkTargets, plainTextOf, publishableMarkdown, resolveLinkTarget, sectionOf } from "./siteText";
import { planSite, SiteTooManyPagesError, uploadSite, type SiteSource, type SiteSourceFile } from "./siteBuild";

async function keysFor(siteId = "site-1") {
  const vault = await deriveKeysFromRootBits(new Uint8Array(32).fill(3));
  return { vault, site: await importSiteKeys(await deriveSiteKey(vault.hmacKey, siteId)) };
}

describe("site keys and links", () => {
  it("derives one stable key per site", async () => {
    const vault = await deriveKeysFromRootBits(new Uint8Array(32).fill(3));
    const a1 = await deriveSiteKey(vault.hmacKey, "a");
    const a2 = await deriveSiteKey(vault.hmacKey, "a");
    const b = await deriveSiteKey(vault.hmacKey, "b");
    expect(toBase64(a1)).toBe(toBase64(a2));
    expect(toBase64(a1)).not.toBe(toBase64(b));
    expect(a1.length).toBe(32);
  });

  it("builds and parses the link, with page and heading in the fragment only", async () => {
    const key = new Uint8Array(32).fill(9);
    const url = publicSiteUrl("https://x.test/", "Abc_123-xyzXYZ0001", key, "page12345678", "Über uns");
    expect(url.startsWith("https://x.test/s/Abc_123-xyzXYZ0001#")).toBe(true);
    const parsed = parseSiteFragment(url.slice(url.indexOf("#") + 1));
    expect(parsed?.pageId).toBe("page12345678");
    expect(parsed?.heading).toBe("Über uns");
    expect(Array.from(parsed!.key)).toEqual(Array.from(key));
    expect(parseSiteFragment("tooshort")).toBeNull();
  });

  it("keeps page ids stable per file and refuses a wrong key", async () => {
    const { site } = await keysFor();
    expect(await sitePageId(site, "f1")).toBe(await sitePageId(site, "f1"));
    expect(await sitePageId(site, "f1")).toHaveLength(12);
    const other = (await keysFor("site-2")).site;
    const { sealSiteJson } = await import("./site");
    const blob = await sealSiteJson(site, { v: 1, markdown: "hi" });
    await expect(openSiteJson(other, blob)).rejects.toBeTruthy();
    expect((await openSiteJson<SitePageBlob>(site, blob)).markdown).toBe("hi");
  });

  it("round-trips the settings under the vault key", async () => {
    const { vault } = await keysFor();
    const config = { ...newSiteConfig("Recipes", ["Recipes"]), published: { f: { p: "Recipes/A.md", h: "h1" } }, dirty: true };
    expect(await openSiteConfig(vault.aesKey, await sealSiteConfig(vault.aesKey, config))).toEqual(config);
    expect(generateSalt().length).toBe(16);
  });
});

describe("site selection", () => {
  const notes = ["A/one.md", "A/two.md", "A/B/three.md", "A/B/four.md", "C/five.md", "top.md"];

  it("lets the most specific rule win", () => {
    const rules = { include: ["A"], exclude: ["A/B"] };
    expect(siteRuleOf(rules, "A/one.md")).toBe("include");
    expect(siteRuleOf(rules, "A/B/three.md")).toBe("exclude");
    expect(siteRuleOf(rules, "C/five.md")).toBeNull();
    expect(siteRuleOf({ include: ["A"], exclude: ["A"] }, "A/one.md")).toBe("exclude");
    expect(siteRuleOf({ include: [""], exclude: [] }, "top.md")).toBe("include");
  });

  it("ticks and unticks with as few rules as possible", () => {
    let rules = setSiteSelection({ include: [], exclude: [] }, "A", true);
    expect(rules).toEqual({ include: ["A"], exclude: [] });
    rules = setSiteSelection(rules, "A/B/four.md", false);
    expect(rules).toEqual({ include: ["A"], exclude: ["A/B/four.md"] });
    rules = setSiteSelection(rules, "A/B", false);
    expect(rules).toEqual({ include: ["A"], exclude: ["A/B"] });
    rules = setSiteSelection(rules, "A/B", true);
    expect(rules).toEqual({ include: ["A"], exclude: [] });
    rules = setSiteSelection(rules, "A", false);
    expect(rules).toEqual({ include: [], exclude: [] });
    rules = setSiteSelection(setSiteSelection(rules, "A/one.md", true), "A", true);
    expect(rules).toEqual({ include: ["A"], exclude: [] });
  });

  it("reports folder states for a three-state checkbox", () => {
    const rules = { include: ["A"], exclude: ["A/B/four.md"] };
    expect(siteFolderState(rules, "A", notes)).toBe("some");
    expect(siteFolderState(rules, "A/B", notes)).toBe("some");
    expect(siteFolderState(rules, "C", notes)).toBe("none");
    expect(siteFolderState({ include: ["A"], exclude: [] }, "A", notes)).toBe("all");
    expect(siteFolderState({ include: ["Empty"], exclude: [] }, "Empty", notes)).toBe("all");
  });

  it("follows renames and finds rules whose path is gone", () => {
    const config = { ...newSiteConfig("x", ["A"]), exclude: ["A/B"], home: "A/one.md" };
    const moved = renameSiteRules(config, "A", "Archive/A");
    expect(moved?.include).toEqual(["Archive/A"]);
    expect(moved?.exclude).toEqual(["Archive/A/B"]);
    expect(moved?.home).toBe("Archive/A/one.md");
    expect(renameSiteRules(config, "C", "D")).toBeNull();
    expect(missingSitePaths(config, new Set(["A", "A/one.md"]))).toEqual(["A/B"]);
  });

  it("counts what is not online yet from the file list alone", () => {
    const files = [
      { id: "1", path: "A/one.md", hash: "h1" },
      { id: "2", path: "A/two.md", hash: "h2-new" },
      { id: "3", path: "A/three.md", hash: "h3" },
      { id: "img", path: "A/pic.png", hash: "i2" },
    ];
    const config = {
      ...newSiteConfig("x", ["A"]),
      published: {
        "1": { p: "A/one.md", h: "h1" },
        "2": { p: "A/two.md", h: "h2" },
        gone: { p: "A/gone.md", h: "g" },
        img: { p: "A/pic.png", h: "i1", a: 1 as const },
      },
    };
    expect(sitePendingChanges(config, files)).toEqual({ added: 1, changed: 2, removed: 1, settings: false, total: 4 });
    expect(sitePendingChanges({ ...config, dirty: true }, files).total).toBe(5);
  });
});

describe("site text", () => {
  it("finds link targets outside code and strips what must not go online", () => {
    const md = "---\npublish: true\nsecret: 1\n---\nSee [[Other#Part|alias]] and ![[pic.png|200]] and [x](sub/Note%20B.md#h) `[[Not]]`\n%%hidden%%\n```\n[[AlsoNot]]\n```\n[web](https://a.test)";
    expect(linkTargets(md).sort()).toEqual(["Other", "pic.png", "sub/Note B.md"].sort());
    const clean = publishableMarkdown(md);
    expect(clean).not.toContain("secret");
    expect(clean).not.toContain("hidden");
    expect(isMarkedPrivate("---\npublish: false\n---\nx")).toBe(true);
    expect(isMarkedPrivate("---\npublish: 'no'\n---\nx")).toBe(true);
    expect(isMarkedPrivate("publish: false")).toBe(false);
  });

  it("makes plain text, heading ids and sections", () => {
    expect(plainTextOf("# Title\n\nSome **bold** [[Link|shown]] text ![[img.png]]")).toBe("Title Some bold shown text");
    expect(headingSlug("Über **uns** & [[Link]]")).toBe("über-uns-link");
    expect(sectionOf("# A\na\n## B\nb\n# C\nc", "B")).toBe("## B\nb");
    expect(sectionOf("# A\na", "Z")).toBeNull();
  });

  it("resolves links the way the vault does", () => {
    const files = [{ path: "Notes/Lasagne.md" }, { path: "Other/Lasagne.md" }, { path: "Notes/Sub/Deep.md" }, { path: "img/pic.png" }];
    const index = buildLinkIndex(files);
    expect(resolveLinkTarget(index, "Lasagne", "Other/x.md")?.path).toBe("Other/Lasagne.md");
    expect(resolveLinkTarget(index, "Lasagne", "Notes/x.md")?.path).toBe("Notes/Lasagne.md");
    expect(resolveLinkTarget(index, "Sub/Deep", "")?.path).toBe("Notes/Sub/Deep.md");
    expect(resolveLinkTarget(index, "pic.png", "")?.path).toBe("img/pic.png");
    expect(resolveLinkTarget(index, "notes/lasagne.md", "")?.path).toBe("Notes/Lasagne.md");
    expect(resolveLinkTarget(index, "Missing", "")).toBeNull();
  });
});

function fakeVault(texts: Record<string, string>, binaries: Record<string, number> = {}) {
  const files: SiteSourceFile[] = [];
  let n = 0;
  for (const [path, text] of Object.entries(texts)) files.push({ id: `id-${n++}`, path, hash: `h:${text}`, size: text.length });
  for (const [path, size] of Object.entries(binaries)) files.push({ id: `id-${n++}`, path, hash: `b:${path}`, size });
  const reads: string[] = [];
  const source: SiteSource = {
    files,
    async readText(file) {
      reads.push(file.path);
      return texts[file.path];
    },
    async readBytes(file) {
      return new Uint8Array(file.size).fill(1);
    },
  };
  return { files, source, reads };
}

describe("planning and uploading a site", () => {
  it("builds pages, refs, images, search and a start page", async () => {
    const { site } = await keysFor();
    const { source } = fakeVault(
      {
        "Recipes/Index.md": "Start: [[Lasagne]] and [[Private]] and [[Elsewhere]]",
        "Recipes/Lasagne.md": "# Lasagne\n![[pic.png]] back to [[Index]]",
        "Recipes/Private.md": "---\npublish: false\n---\nsecret",
        "Elsewhere.md": "not in the site",
      },
      { "Recipes/pic.png": 10, "Recipes/huge.png": 30 * 1024 * 1024 },
    );
    const plan = await planSite(site, newSiteConfig("Recipes", ["Recipes"]), source, null);
    const m = plan.manifest;
    expect(m.pages.map((p) => p.path)).toEqual(["Index.md", "Lasagne.md"]);
    expect(m.home).toBe(m.pages[0].id);
    const index = m.pages[0];
    expect(index.refs.Lasagne).toBe(`p:${m.pages[1].id}`);
    expect(index.refs.Private).toBeNull();
    expect(index.refs.Elsewhere).toBeNull();
    const assetRef = m.pages[1].refs["pic.png"]!;
    expect(assetRef.startsWith("a:")).toBe(true);
    expect(m.assets[assetRef.slice(2)]).toEqual({ name: "pic.png", mime: "image/png", size: 10 });
    expect(plan.privateNotes).toEqual(["Recipes/Private.md"]);
    expect(plan.changes.map((c) => c.kind)).toEqual(["added", "added"]);
    expect(m.search.length).toBeGreaterThan(0);

    const chunkBlob = await plan.blobs.get(m.search[0])!();
    const chunk = await openSiteJson<SiteSearchChunk>(site, chunkBlob);
    expect(chunk.pages.length).toBeGreaterThan(0);
    const pageBlob = await openSiteJson<SitePageBlob>(site, await plan.blobs.get(m.pages[0].blob)!());
    expect(pageBlob.markdown).toContain("Start:");
    const image = await openSiteBytes(site, await plan.blobs.get(assetRef.slice(2))!());
    expect(image.length).toBe(10);
  });

  it("reads only what changed and reports moves and removals", async () => {
    const { site } = await keysFor();
    const first = fakeVault({ "A/one.md": "one [[two]]", "A/two.md": "two", "A/three.md": "three" });
    const config = newSiteConfig("A", ["A"]);
    const plan1 = await planSite(site, config, first.source, null);

    const files = first.files
      .filter((f) => f.path !== "A/three.md")
      .map((f) => (f.path === "A/two.md" ? { ...f, path: "A/sub/two.md" } : f.path === "A/one.md" ? { ...f, hash: "h:changed" } : f));
    const reads: string[] = [];
    const source: SiteSource = {
      files,
      readText: async (f) => {
        reads.push(f.path);
        return f.path === "A/one.md" ? "one changed [[two]]" : "two";
      },
      readBytes: async () => new Uint8Array(0),
    };
    const plan2 = await planSite(site, config, source, plan1.manifest);
    expect(reads).toEqual(["A/one.md"]);
    const kinds = plan2.changes.map((c) => `${c.kind}:${c.path}`).sort();
    expect(kinds).toEqual(["changed:one.md", "moved:sub/two.md", "removed:three.md"]);
    expect(plan2.manifest.pages.find((p) => p.title === "one")!.refs.two).toMatch(/^p:/);
  });

  it("refuses too many pages", async () => {
    const { site } = await keysFor();
    const texts: Record<string, string> = {};
    for (let i = 0; i < 2001; i++) texts[`n${i}.md`] = String(i);
    await expect(planSite(site, newSiteConfig("x", [""]), fakeVault(texts).source, null)).rejects.toBeInstanceOf(SiteTooManyPagesError);
  });

  it("uploads only missing blobs and then commits the manifest", async () => {
    const { site } = await keysFor();
    const { source } = fakeVault({ "a.md": "a", "b.md": "b" });
    const plan = await planSite(site, newSiteConfig("x", [""]), source, null);
    const ids = [...plan.blobs.keys()];
    const uploaded: string[] = [];
    let committed: { manifest: Uint8Array; ids: string[] } | null = null;
    await uploadSite(site, plan, {
      missing: async (asked) => asked.filter((id) => id !== ids[0]),
      upload: async (id) => {
        uploaded.push(id);
      },
      commit: async (manifest, blobIds) => {
        committed = { manifest, ids: blobIds };
      },
    });
    expect(uploaded.sort()).toEqual(ids.slice(1).sort());
    expect(committed!.ids.sort()).toEqual([...ids].sort());
    const manifest = await openSiteJson<SiteManifest>(site, committed!.manifest);
    expect(manifest.pages).toHaveLength(2);
  });
});
