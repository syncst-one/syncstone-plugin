import { Modal, Notice, setIcon, type App } from "obsidian";
import { SITE_MAX_PAGES, SiteManifestTooLargeError, SiteTooManyPagesError, type SiteChange, type SitePlan } from "@websync/shared";
import { t, tn } from "../i18n/index.js";
import type { SiteService } from "../publish/SiteService.js";
import { openExternal } from "../openExternal.js";
import { describeError } from "./SitesModal.js";

type Phase =
  | { kind: "planning"; done: number; total: number }
  | { kind: "review"; plan: SitePlan }
  | { kind: "uploading"; plan: SitePlan; done: number; total: number }
  | { kind: "done"; link: string }
  | { kind: "error"; message: string };

const CHANGE_ICON: Record<SiteChange["kind"], string> = { added: "plus", changed: "pencil", moved: "arrow-right", removed: "x" };
const CHANGE_LIST_LIMIT = 200;

function errorText(err: unknown): string {
  if (err instanceof SiteTooManyPagesError) return t("p.site.err.tooManyPages", { count: SITE_MAX_PAGES, selected: err.pages });
  if (err instanceof SiteManifestTooLargeError) return t("p.site.err.tooLarge");
  return describeError(err);
}

/** Shows what a new version of a website changes (nothing is uploaded before the owner confirms), then puts it online. */
export class SitePublishModal extends Modal {
  private phase: Phase = { kind: "planning", done: 0, total: 0 };
  private closed = false;

  constructor(
    app: App,
    private readonly service: SiteService,
    private readonly siteId: string,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("syncstone-site-publish");
    const entry = this.service.sites.get(this.siteId);
    this.titleEl.setText(t(entry?.item.publishedAt ? "p.site.dialog.update" : "p.site.dialog.publish", { site: entry?.config.title ?? "" }));
    void this.plan();
  }

  onClose(): void {
    this.closed = true;
    this.contentEl.empty();
  }

  private set(phase: Phase): void {
    if (this.closed) return;
    this.phase = phase;
    this.render();
  }

  private async plan(): Promise<void> {
    this.set({ kind: "planning", done: 0, total: 0 });
    try {
      const plan = await this.service.plan(this.siteId, (done, total) => this.set({ kind: "planning", done, total }));
      this.set({ kind: "review", plan });
    } catch (err) {
      this.set({ kind: "error", message: errorText(err) });
    }
  }

  private async publish(plan: SitePlan): Promise<void> {
    this.set({ kind: "uploading", plan, done: 0, total: 0 });
    try {
      await this.service.publish(this.siteId, plan, (done, total) => this.set({ kind: "uploading", plan, done, total }));
      const link = await this.service.link(this.siteId);
      await navigator.clipboard.writeText(link).catch(() => undefined);
      this.set({ kind: "done", link });
    } catch (err) {
      this.set({ kind: "error", message: errorText(err) });
    }
  }

  private progress(text: string, done: number, total: number): void {
    const box = this.contentEl.createDiv({ cls: "syncstone-site-progress" });
    box.createDiv({ text });
    const bar = box.createEl("progress");
    bar.max = Math.max(1, total);
    bar.value = done;
  }

  private buttons(): HTMLElement {
    return this.contentEl.createDiv({ cls: "syncstone-site-buttons" });
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    const phase = this.phase;
    const published = Boolean(this.service.sites.get(this.siteId)?.item.publishedAt);

    if (phase.kind === "planning") {
      this.progress(phase.total > 0 ? t("p.site.planning", { done: phase.done, total: phase.total }) : t("p.site.planningStart"), phase.done, phase.total);
      return;
    }
    if (phase.kind === "error") {
      contentEl.createEl("p", { cls: "syncstone-error-text", text: phase.message });
      const row = this.buttons();
      row.createEl("button", { text: t("p.site.close") }).addEventListener("click", () => this.close());
      row.createEl("button", { cls: "mod-cta", text: t("p.site.retry") }).addEventListener("click", () => void this.plan());
      return;
    }
    if (phase.kind === "done") {
      const p = contentEl.createEl("p", { cls: "syncstone-site-done" });
      setIcon(p.createSpan(), "check-circle");
      p.createSpan({ text: t("p.site.done") });
      const row = contentEl.createDiv({ cls: "syncstone-publish-link" });
      const input = row.createEl("input", { type: "text", attr: { readonly: "true" } });
      input.value = phase.link;
      input.addEventListener("focus", () => input.select());
      row.createEl("button", { text: t("p.pub.copy") }).addEventListener("click", () => {
        void navigator.clipboard.writeText(phase.link).then(
          () => new Notice(t("p.pub.copied")),
          () => new Notice(t("p.pub.copyFailed")),
        );
      });
      const buttons = this.buttons();
      buttons.createEl("button", { text: t("p.site.close") }).addEventListener("click", () => this.close());
      buttons.createEl("button", { cls: "mod-cta", text: t("p.site.open") }).addEventListener("click", () => openExternal(phase.link));
      return;
    }

    this.renderReview(phase.plan, published);
    if (phase.kind === "uploading") {
      this.progress(phase.total > 0 ? t("p.site.uploading", { done: phase.done, total: phase.total }) : t("p.site.uploadingStart"), phase.done, phase.total);
      return;
    }
    const row = this.buttons();
    row.createEl("button", { text: t("common.cancel") }).addEventListener("click", () => this.close());
    const go = row.createEl("button", { cls: "mod-cta", text: t(published ? "p.site.doUpdate" : "p.site.doPublish") });
    go.disabled = phase.plan.manifest.pages.length === 0;
    go.addEventListener("click", () => void this.publish(phase.plan));
  }

  private renderReview(plan: SitePlan, published: boolean): void {
    const { contentEl } = this;
    const pages = plan.manifest.pages.length;
    if (pages === 0) {
      contentEl.createEl("p", { cls: "syncstone-error-text", text: t("p.site.review.empty") });
      return;
    }
    const dirty = this.service.sites.get(this.siteId)?.config.dirty ?? false;
    contentEl.createEl("p", { cls: "setting-item-description", text: t("p.site.review.note") });
    const chips = contentEl.createDiv({ cls: "syncstone-publish-chips" });
    chips.createSpan({ cls: "syncstone-publish-chip", text: tn("p.site.status.pages", pages) });
    const images = Object.keys(plan.manifest.assets).length;
    if (images > 0) chips.createSpan({ cls: "syncstone-publish-chip", text: tn("p.site.review.images", images) });

    const counts = { added: 0, changed: 0, moved: 0, removed: 0 };
    for (const c of plan.changes) counts[c.kind]++;
    if (published && plan.changes.length === 0 && plan.imagesAdded === 0 && plan.imagesRemoved === 0 && !dirty) {
      contentEl.createEl("p", { text: t("p.site.review.nothing") });
    } else {
      const summary = contentEl.createDiv({ cls: "syncstone-site-summary" });
      if (!published) summary.createSpan({ text: t("p.site.review.first") });
      else {
        for (const kind of ["added", "changed", "moved", "removed"] as const) if (counts[kind] > 0) summary.createSpan({ text: tn(`p.site.review.${kind}`, counts[kind]) });
        if (plan.imagesAdded > 0) summary.createSpan({ text: tn("p.site.review.imagesAdded", plan.imagesAdded) });
        if (plan.imagesRemoved > 0) summary.createSpan({ text: tn("p.site.review.imagesRemoved", plan.imagesRemoved) });
        if (dirty) summary.createSpan({ text: t("p.site.review.settings") });
      }
      if (plan.changes.length > 0) {
        const list = contentEl.createEl("ul", { cls: "syncstone-site-changes" });
        for (const c of plan.changes.slice(0, CHANGE_LIST_LIMIT)) {
          const li = list.createEl("li", { cls: `is-${c.kind}` });
          setIcon(li.createSpan({ cls: "syncstone-site-icon" }), CHANGE_ICON[c.kind]);
          li.createSpan({ cls: "syncstone-site-name", text: c.path.replace(/\.md$/i, "") });
          if (c.from) li.createSpan({ cls: "syncstone-site-n", text: t("p.site.review.from", { path: c.from.replace(/\.md$/i, "") }) });
        }
        if (plan.changes.length > CHANGE_LIST_LIMIT) list.createEl("li", { cls: "syncstone-site-n", text: tn("p.site.review.more", plan.changes.length - CHANGE_LIST_LIMIT) });
      }
    }
    const details = (summaryText: string, items: string[]) => {
      if (items.length === 0) return;
      const el = contentEl.createEl("details", { cls: "syncstone-site-details" });
      el.createEl("summary", { text: summaryText });
      const ul = el.createEl("ul");
      for (const p of items) ul.createEl("li", { text: p });
    };
    details(tn("p.site.review.private", plan.privateNotes.length), plan.privateNotes);
    details(tn("p.site.review.largeImages", plan.largeImages.length), plan.largeImages);
  }
}
