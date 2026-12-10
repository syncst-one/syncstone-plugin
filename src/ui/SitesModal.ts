import { Modal, Notice, Setting, setIcon, type App } from "obsidian";
import {
  SITE_MAX_PER_VAULT,
  isPathInSite,
  missingSitePaths,
  noteTitle,
  selectSiteNotes,
  setSiteSelection,
  type PublishOptions,
  type SiteConfig,
  type SiteOptions,
} from "@websync/shared";
import { currentLocale, t, tn } from "../i18n/index.js";
import type { SiteEntry, SiteService } from "../publish/SiteService.js";
import { SyncstoneApiError } from "../sync/httpClient.js";
import { SitePublishModal } from "./SitePublishModal.js";

type Expiry = "keep" | "never" | "1h" | "1d" | "7d" | "30d" | "custom";
const EXPIRY_MS: Record<string, number> = { "1h": 3_600_000, "1d": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000 };

function toLocalInput(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const formatDate = (iso: string) => new Date(iso).toLocaleString(currentLocale(), { dateStyle: "medium", timeStyle: "short" });
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function describeError(err: unknown): string {
  if (err instanceof SyncstoneApiError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

interface FolderNode {
  path: string;
  name: string;
  folders: FolderNode[];
  notes: string[];
  total: number;
  selected: number;
}

function parentOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

/** Folders with their notes and how many of those the site covers (counted once per note up the chain). */
function selectionTree(notes: string[], config: SiteConfig): FolderNode {
  const root: FolderNode = { path: "", name: "", folders: [], notes: [], total: 0, selected: 0 };
  const byPath = new Map<string, FolderNode>([["", root]]);
  const folderOf = (path: string): FolderNode => {
    const hit = byPath.get(path);
    if (hit) return hit;
    const parent = folderOf(parentOf(path));
    const node: FolderNode = { path, name: path.slice(path.lastIndexOf("/") + 1), folders: [], notes: [], total: 0, selected: 0 };
    parent.folders.push(node);
    byPath.set(path, node);
    return node;
  };
  for (const note of notes) {
    const inSite = isPathInSite(config, note);
    folderOf(parentOf(note)).notes.push(note);
    for (let dir = parentOf(note); ; dir = parentOf(dir)) {
      const node = byPath.get(dir)!;
      node.total++;
      if (inSite) node.selected++;
      if (dir === "") break;
    }
  }
  const sort = (node: FolderNode) => {
    node.folders.sort((a, b) => collator.compare(a.name, b.name));
    node.notes.sort((a, b) => collator.compare(a, b));
    node.folders.forEach(sort);
  };
  sort(root);
  return root;
}

const stateOf = (n: FolderNode): "all" | "none" | "some" => (n.selected === 0 ? "none" : n.selected === n.total ? "all" : "some");

/**
 * The vault's websites: the list, and the editor of one (which folders and notes, start page, appearance, link, expiry,
 * password). Publishing opens the review dialog.
 */
export class SitesModal extends Modal {
  private openId: string | null;
  private expanded = new Set<string>();
  private expandedFor: string | null = null;
  private stop: (() => void) | null = null;
  private scrollTop = 0;
  // Link settings being edited (kept across re-renders).
  private expiry: Expiry = "never";
  private custom = toLocalInput(new Date(Date.now() + 7 * 86_400_000));
  private password = "";
  private removePassword = false;
  private link: string | null = null;
  // Whether the open site has notes to put online (filled in after each render) and its main button.
  private contentPending = false;
  private primaryButton: HTMLButtonElement | null = null;
  private closed = false;

  constructor(
    app: App,
    private readonly service: SiteService,
    siteId?: string,
  ) {
    super(app);
    this.openId = siteId ?? null;
  }

  onOpen(): void {
    this.closed = false;
    this.modalEl.addClass("syncstone-sites");
    this.stop = this.service.onChange(() => this.render());
    this.render();
    void this.service.load().catch((err) => new Notice(describeError(err)));
  }

  onClose(): void {
    // Closing keeps a typed expiry or password instead of dropping it.
    this.closed = true;
    if (this.openId) this.saveAccessInBackground(this.openId);
    this.stop?.();
    this.contentEl.empty();
  }

  private render(): void {
    this.scrollTop = this.contentEl.scrollTop;
    const entry = this.openId ? this.service.sites.get(this.openId) : undefined;
    if (this.openId && entry) this.renderEditor(this.openId, entry);
    else {
      this.openId = null;
      this.renderList();
    }
    this.contentEl.scrollTop = this.scrollTop;
  }

  private show(siteId: string | null): void {
    if (this.openId && this.openId !== siteId) this.saveAccessInBackground(this.openId);
    this.openId = siteId;
    this.link = null;
    this.password = "";
    this.removePassword = false;
    const entry = siteId ? this.service.sites.get(siteId) : undefined;
    this.expiry = entry?.item.expiresAt ? "keep" : "never";
    this.contentEl.scrollTop = 0;
    this.scrollTop = 0;
    this.render();
  }

  private renderList(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.titleEl.setText(t("p.site.title"));
    contentEl.createEl("p", { cls: "setting-item-description", text: t("p.site.intro") });
    if (!this.service.ready) {
      contentEl.createEl("p", { text: t("p.pub.loading") });
      return;
    }
    if (this.service.sites.size === 0) contentEl.createEl("p", { cls: "syncstone-site-empty", text: t("p.site.none") });
    for (const [id, entry] of this.service.sites) {
      const card = contentEl.createDiv({ cls: "syncstone-site-card" });
      const head = card.createDiv({ cls: "syncstone-site-card-head" });
      setIcon(head.createSpan(), "globe");
      const title = head.createEl("a", { text: entry.config.title || t("p.site.untitled"), href: "#" });
      title.addEventListener("click", (e) => {
        e.preventDefault();
        this.show(id);
      });
      this.renderChips(card.createDiv({ cls: "syncstone-publish-chips" }), id, entry);
      const actions = card.createDiv({ cls: "syncstone-site-card-actions" });
      actions.createEl("button", { text: t("p.site.edit") }).addEventListener("click", () => this.show(id));
      if (entry.item.publishedAt) actions.createEl("button", { text: t("p.site.copyLink") }).addEventListener("click", () => void this.copyLink(id));
      const publish = actions.createEl("button", { cls: "mod-cta", text: t(entry.item.publishedAt ? "p.site.update" : "p.site.publish") });
      publish.addEventListener("click", () => new SitePublishModal(this.app, this.service, id).open());
    }
    const full = this.service.sites.size >= SITE_MAX_PER_VAULT;
    new Setting(contentEl)
      .setDesc(full ? t("p.site.err.limit", { count: SITE_MAX_PER_VAULT }) : "")
      .addButton((b) =>
        b
          .setButtonText(t("p.site.new"))
          .setCta()
          .setDisabled(full)
          .onClick(async () => {
            try {
              this.show(await this.service.create(this.app.vault.getName(), []));
            } catch (err) {
              new Notice(describeError(err));
            }
          }),
      );
  }

  private renderChips(el: HTMLElement, siteId: string, entry: SiteEntry): void {
    const { item, config } = entry;
    if (!item.publishedAt) {
      el.createSpan({ cls: "syncstone-publish-chip", text: t("p.site.status.never") });
      return;
    }
    const pages = Object.values(config.published).filter((p) => !p.x && !p.a).length;
    el.createSpan({ cls: "syncstone-publish-chip", text: tn("p.site.status.pages", pages) });
    const pending = el.createSpan({ cls: "syncstone-publish-chip", text: "…" });
    void this.service.pending(siteId).then((p) => {
      if (!p || p.total === 0) pending.setText(t("p.site.status.current"));
      else {
        pending.setText(tn("p.site.status.pending", p.total));
        pending.addClass("is-pending");
      }
    });
    if (item.expiresAt && new Date(item.expiresAt).getTime() <= Date.now()) {
      el.createSpan({ cls: "syncstone-publish-chip is-warn", text: t("p.pub.expiredOn", { date: formatDate(item.expiresAt) }) });
    }
    if (item.hasPassword) el.createSpan({ cls: "syncstone-publish-chip", text: t("p.pub.passwordSet") });
    el.createSpan({ cls: "syncstone-publish-chip", text: tn("p.pub.views", item.views) });
  }

  private async copyLink(siteId: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(await this.service.link(siteId));
      new Notice(t("p.pub.copied"));
    } catch (err) {
      new Notice(describeError(err));
    }
  }

  private async save(siteId: string, next: SiteConfig): Promise<void> {
    try {
      await this.service.saveConfig(siteId, next);
    } catch (err) {
      new Notice(describeError(err));
    }
  }

  private renderEditor(siteId: string, entry: SiteEntry): void {
    const { contentEl } = this;
    const { item, config } = entry;
    contentEl.empty();
    this.titleEl.setText(config.title || t("p.site.untitled"));

    const back = contentEl.createEl("a", { cls: "syncstone-site-back", text: `← ${t("p.site.back")}`, href: "#" });
    back.addEventListener("click", (e) => {
      e.preventDefault();
      this.show(null);
    });
    this.renderChips(contentEl.createDiv({ cls: "syncstone-publish-chips" }), siteId, entry);

    new Setting(contentEl)
      .setName(t("p.site.name"))
      .setDesc(t("p.site.nameDesc"))
      .addText((text) => {
        text.setValue(config.title);
        text.inputEl.maxLength = 120;
        text.inputEl.addEventListener("blur", () => {
          const value = text.getValue().trim();
          if (value && value !== config.title) void this.save(siteId, { ...config, title: value });
        });
      });

    new Setting(contentEl).setName(t("p.site.content")).setHeading();
    contentEl.createEl("p", { cls: "setting-item-description", text: t("p.site.contentDesc") });
    const notes = this.app.vault
      .getMarkdownFiles()
      .map((f) => f.path)
      .filter((p) => !p.split("/").some((part) => part.startsWith(".")));
    const selected = selectSiteNotes(
      config,
      notes.map((path) => ({ path })),
    ).sort((a, b) => collator.compare(a.path, b.path));
    contentEl.createDiv({ cls: "syncstone-site-count", text: tn("p.site.selectedNotes", selected.length) });

    const existing = new Set<string>([...notes, ...this.service.folders(), ...this.app.vault.getFiles().map((f) => f.path)]);
    const missing = missingSitePaths(config, existing);
    if (missing.length > 0) {
      const warn = contentEl.createDiv({ cls: "syncstone-site-warning" });
      warn.createDiv({ text: t("p.site.missing") });
      const list = warn.createEl("ul");
      for (const p of missing) list.createEl("li", { text: p });
      warn.createEl("button", { text: t("p.site.missingRemove") }).addEventListener("click", () =>
        void this.save(siteId, {
          ...config,
          include: config.include.filter((p) => !missing.includes(p)),
          exclude: config.exclude.filter((p) => !missing.includes(p)),
          home: config.home && missing.includes(config.home) ? null : config.home,
        }),
      );
    }
    this.renderTree(contentEl, siteId, config, notes);

    new Setting(contentEl).setName(t("p.site.look")).setHeading();
    new Setting(contentEl)
      .setName(t("p.site.home"))
      .setDesc(t("p.site.homeDesc"))
      .addDropdown((dropdown) => {
        dropdown.addOption("", t("p.site.homeAuto"));
        if (config.home && !selected.some((f) => f.path === config.home)) dropdown.addOption(config.home, noteTitle(config.home));
        for (const f of selected) dropdown.addOption(f.path, f.path.replace(/\.md$/i, ""));
        dropdown.selectEl.addClass("syncstone-site-home");
        dropdown.setValue(config.home ?? "").onChange((value) => void this.save(siteId, { ...config, home: value || null }));
      });
    const option = (key: keyof SiteOptions, name: Parameters<typeof t>[0], desc: Parameters<typeof t>[0]) =>
      new Setting(contentEl)
        .setName(t(name))
        .setDesc(t(desc))
        .addToggle((toggle) => toggle.setValue(config.options[key]).onChange((value) => void this.save(siteId, { ...config, options: { ...config.options, [key]: value } })));
    option("tree", "p.site.opt.tree", "p.site.opt.treeDesc");
    option("search", "p.site.opt.search", "p.site.opt.searchDesc");
    option("toc", "p.site.opt.toc", "p.site.opt.tocDesc");
    option("graph", "p.site.opt.graph", "p.site.opt.graphDesc");
    option("backlinks", "p.site.opt.backlinks", "p.site.opt.backlinksDesc");

    new Setting(contentEl).setName(t("p.site.access")).setHeading();
    contentEl.createEl("p", { cls: "setting-item-description", text: t("p.site.accessDesc") });
    this.renderAccess(contentEl, siteId, entry);

    const actions = new Setting(contentEl);
    actions.settingEl.addClass("syncstone-publish-actions");
    actions.addButton((button) => {
      button
        .setButtonText(t("p.site.delete.button"))
        .setWarning()
        .onClick(() => void this.remove(siteId, config.title));
      button.buttonEl.addClass("syncstone-publish-stop");
    });
    // One button: saves expiry / password, then (when there are notes to put online) opens the review.
    actions.addButton((button) => {
      this.primaryButton = button.buttonEl;
      button.setCta().onClick(async () => {
        const { options, invalid } = this.accessOptions(siteId);
        if (invalid) {
          new Notice(t("p.pub.pastDate"));
          return;
        }
        const dirty = Object.keys(options).length > 0;
        if (dirty && !(await this.saveAccess(siteId, options))) return;
        if (this.contentPending || !dirty) new SitePublishModal(this.app, this.service, siteId).open();
      });
    });
    this.contentPending = !item.publishedAt;
    this.refreshPrimary(siteId);
    if (item.publishedAt) {
      void this.service.pending(siteId).then((p) => {
        this.contentPending = !!p && p.total > 0;
        this.refreshPrimary(siteId);
      });
    }
  }

  /** The main button's label: "Save" when only the link settings changed, else the review. */
  private refreshPrimary(siteId: string): void {
    const button = this.primaryButton;
    const entry = this.service.sites.get(siteId);
    if (!button || !entry) return;
    const dirty = Object.keys(this.accessOptions(siteId).options).length > 0;
    button.setText(dirty && !this.contentPending ? t("p.site.saveAccess") : t(entry.item.publishedAt ? "p.site.reviewUpdate" : "p.site.reviewPublish"));
  }

  /** The link options the typed expiry / password change (empty when nothing), and whether they cannot be saved. */
  private accessOptions(siteId: string): { options: PublishOptions; invalid: boolean } {
    const options: PublishOptions = {};
    const expiresAt = this.service.sites.get(siteId)?.item.expiresAt ?? null;
    const invalid = this.expiry === "custom" && !(new Date(this.custom).getTime() > Date.now());
    if (this.expiry === "never" && expiresAt) options.expiresAt = null;
    else if (this.expiry === "custom" && !invalid) options.expiresAt = new Date(this.custom).toISOString();
    else if (this.expiry in EXPIRY_MS) options.expiresAt = new Date(Date.now() + EXPIRY_MS[this.expiry]).toISOString();
    if (this.password) options.password = this.password;
    else if (this.removePassword) options.password = null;
    return { options, invalid };
  }

  private async saveAccess(siteId: string, options: PublishOptions): Promise<boolean> {
    // Cleared at once, so closing the dialog meanwhile does not save the same thing twice.
    const typed = { password: this.password, removePassword: this.removePassword };
    this.password = "";
    this.removePassword = false;
    try {
      await this.service.updateOptions(siteId, options);
      if (this.expiry !== "never") this.expiry = this.service.sites.get(siteId)?.item.expiresAt ? "keep" : "never";
      new Notice(t("p.pub.saved"));
      if (this.openId === siteId && this.closed === false) this.render();
      return true;
    } catch (err) {
      if (this.openId === siteId) Object.assign(this, typed);
      new Notice(describeError(err));
      return false;
    }
  }

  private saveAccessInBackground(siteId: string): void {
    const { options, invalid } = this.accessOptions(siteId);
    if (invalid || Object.keys(options).length === 0) return;
    void this.saveAccess(siteId, options);
  }

  private renderTree(parent: HTMLElement, siteId: string, config: SiteConfig, notes: string[]): void {
    const tree = parent.createDiv({ cls: "syncstone-site-tree" });
    if (notes.length === 0) {
      tree.createDiv({ cls: "syncstone-site-empty", text: t("p.site.noNotes") });
      return;
    }
    const root = selectionTree(notes, config);
    // Folders that are partly on the site start open, once per site.
    if (this.expandedFor !== siteId) {
      this.expandedFor = siteId;
      this.expanded = new Set();
      const walk = (node: FolderNode) => {
        for (const child of node.folders)
          if (stateOf(child) === "some") {
            this.expanded.add(child.path);
            walk(child);
          }
      };
      walk(root);
    }
    const change = (path: string, include: boolean) => void this.save(siteId, { ...config, ...setSiteSelection(config, path, include) });
    const checkbox = (row: HTMLElement, state: "all" | "none" | "some", path: string) => {
      const box = row.createEl("input", { type: "checkbox" });
      box.checked = state === "all";
      box.indeterminate = state === "some";
      box.addEventListener("change", () => change(path, box.checked));
    };

    const rootRow = tree.createDiv({ cls: "syncstone-site-row is-root" });
    const rootLabel = rootRow.createEl("label");
    checkbox(rootLabel, stateOf(root), "");
    rootLabel.createSpan({ cls: "syncstone-site-name", text: t("p.site.wholeVault") });
    rootLabel.createSpan({ cls: "syncstone-site-n", text: `${root.selected}/${root.total}` });

    const renderChildren = (node: FolderNode, depth: number) => {
      for (const folder of node.folders) {
        const row = tree.createDiv({ cls: "syncstone-site-row" });
        row.style.paddingInlineStart = `${4 + depth * 18}px`;
        const open = this.expanded.has(folder.path);
        const chevron = row.createSpan({ cls: open ? "syncstone-site-chevron" : "syncstone-site-chevron is-collapsed" });
        setIcon(chevron, "chevron-down");
        chevron.addEventListener("click", () => {
          if (this.expanded.has(folder.path)) this.expanded.delete(folder.path);
          else this.expanded.add(folder.path);
          this.render();
        });
        const label = row.createEl("label");
        checkbox(label, stateOf(folder), folder.path);
        setIcon(label.createSpan({ cls: "syncstone-site-icon" }), "folder");
        label.createSpan({ cls: "syncstone-site-name", text: folder.name });
        label.createSpan({ cls: "syncstone-site-n", text: `${folder.selected}/${folder.total}` });
        if (open) renderChildren(folder, depth + 1);
      }
      for (const note of node.notes) {
        const row = tree.createDiv({ cls: "syncstone-site-row" });
        row.style.paddingInlineStart = `${4 + depth * 18 + 22}px`;
        const label = row.createEl("label");
        checkbox(label, isPathInSite(config, note) ? "all" : "none", note);
        setIcon(label.createSpan({ cls: "syncstone-site-icon" }), "file-text");
        label.createSpan({ cls: "syncstone-site-name", text: noteTitle(note) });
      }
    };
    renderChildren(root, 0);
  }

  private renderAccess(parent: HTMLElement, siteId: string, entry: SiteEntry): void {
    const { item } = entry;
    if (item.publishedAt) {
      const row = parent.createDiv({ cls: "syncstone-publish-link" });
      const input = row.createEl("input", { type: "text", attr: { readonly: "true", "aria-label": t("p.pub.link") } });
      input.addEventListener("focus", () => input.select());
      const copy = row.createEl("button", { cls: "mod-cta", text: t("p.pub.copy") });
      copy.addEventListener("click", () => void this.copyLink(siteId));
      if (this.link) input.value = this.link;
      else
        void this.service
          .link(siteId)
          .then((link) => {
            this.link = link;
            input.value = link;
          })
          .catch(() => undefined);
    } else {
      parent.createEl("p", { cls: "setting-item-description", text: t("p.site.linkAfterPublish") });
    }

    new Setting(parent).setName(t("p.pub.expiry")).addDropdown((dropdown) => {
      if (item.expiresAt) dropdown.addOption("keep", t("p.pub.expiry.keep", { date: formatDate(item.expiresAt) }));
      dropdown
        .addOption("never", t("p.pub.expiry.never"))
        .addOption("1h", t("p.pub.expiry.1h"))
        .addOption("1d", t("p.pub.expiry.1d"))
        .addOption("7d", t("p.pub.expiry.7d"))
        .addOption("30d", t("p.pub.expiry.30d"))
        .addOption("custom", t("p.pub.expiry.custom"))
        .setValue(this.expiry)
        .onChange((value) => {
          this.expiry = value as Expiry;
          this.render();
        });
    });
    if (this.expiry === "custom") {
      new Setting(parent).addText((text) => {
        text.inputEl.type = "datetime-local";
        text.inputEl.min = toLocalInput(new Date());
        text.setValue(this.custom).onChange((value) => {
          this.custom = value;
          this.refreshPrimary(siteId);
        });
      });
    }
    new Setting(parent)
      .setName(t("p.pub.password"))
      .setDesc(t("p.site.passwordHint"))
      .addText((text) => {
        text.inputEl.type = "password";
        text.inputEl.autocomplete = "new-password";
        text.inputEl.maxLength = 200;
        text
          .setPlaceholder(item.hasPassword ? t("p.pub.password.placeholderSet") : t("p.pub.password.placeholder"))
          .setDisabled(this.removePassword)
          .setValue(this.password)
          .onChange((value) => {
            this.password = value;
            this.refreshPrimary(siteId);
          });
      });
    if (item.hasPassword) {
      new Setting(parent).setName(t("p.pub.password.remove")).addToggle((toggle) =>
        toggle.setValue(this.removePassword).onChange((value) => {
          this.removePassword = value;
          if (value) this.password = "";
          this.render();
        }),
      );
    }
  }

  private async remove(siteId: string, title: string): Promise<void> {
    const ok = await confirmDialog(this.app, t("p.site.delete.title", { site: title }), t(this.service.sites.get(siteId)?.item.publishedAt ? "p.site.delete.messageOnline" : "p.site.delete.message"));
    if (!ok) return;
    try {
      await this.service.remove(siteId);
      new Notice(t("p.site.deleted", { site: title }));
      this.show(null);
    } catch (err) {
      new Notice(describeError(err));
    }
  }
}

/** A small yes/no dialog over the current one. */
function confirmDialog(app: App, title: string, message: string): Promise<boolean> {
  return new Promise((resolve) => {
    const modal = new Modal(app);
    let answered = false;
    modal.titleEl.setText(title);
    modal.contentEl.createEl("p", { text: message });
    new Setting(modal.contentEl)
      .addButton((b) => b.setButtonText(t("common.cancel")).onClick(() => modal.close()))
      .addButton((b) =>
        b
          .setButtonText(t("p.site.delete.confirm"))
          .setWarning()
          .onClick(() => {
            answered = true;
            modal.close();
          }),
      );
    modal.onClose = () => resolve(answered);
    modal.open();
  });
}
