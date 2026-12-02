import type { EditorState, Extension } from "@codemirror/state";
import { Annotation, EditorSelection } from "@codemirror/state";
import { EditorView, RectangleMarker, ViewPlugin, layer, type LayerMarker, type ViewUpdate } from "@codemirror/view";
import { ySyncFacet } from "y-codemirror.next";
import type { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";

/**
 * Remote cursors and selections, drawn on layers above the text (the way CodeMirror draws its own cursor and
 * selection) instead of as widgets/marks inside it.
 *
 * Why not decorations: y-codemirror.next's renderer (and our earlier one) put the caret and its name flag as a
 * widget into the editable content. Every move of somebody else's cursor then rebuilt the DOM of the lines it
 * left and entered - right next to our own cursor, often. iOS WebKit (the Obsidian app on iPad, Safari) does not
 * cope: the local caret got stuck, predictive text lost its word, and the absolutely positioned flag left
 * coloured stripes behind that were never repainted. Layers live outside the contenteditable, so remote cursors
 * can no longer touch the text, its layout or the native selection.
 *
 * Keep in sync with packages/web/src/workspace/collab/remoteSelections.ts.
 */

const refresh = Annotation.define<true>();

interface AwarenessState {
  cursor?: { anchor?: Y.RelativePosition | null; head?: Y.RelativePosition | null } | null;
  user?: { name?: string; color?: string; colorLight?: string };
}

/** What y-codemirror.next keeps in its facet (its typings differ between versions, so the value is narrowed here). */
interface YSyncConfig {
  ytext: Y.Text;
  awareness: Awareness;
}

const syncConfig = (state: EditorState): YSyncConfig => {
  const config: unknown = state.facet(ySyncFacet);
  return config as YSyncConfig;
};

interface RemotePeer {
  anchor: number;
  head: number;
  name: string;
  color: string;
  colorLight: string;
}

/** Awareness comes from other devices and ends up in a style attribute, so only plain hex colours pass. */
const hex = (v: unknown, fallback: string): string =>
  typeof v === "string" && /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(v) ? v : fallback;

/** A rectangle of somebody else's selection, in that person's (light) colour. */
class TintMarker implements LayerMarker {
  constructor(
    readonly rect: RectangleMarker,
    readonly color: string,
  ) {}

  draw(): HTMLElement {
    const elt = this.rect.draw();
    elt.style.backgroundColor = this.color;
    return elt;
  }

  update(elt: HTMLElement, prev: TintMarker): boolean {
    if (!this.rect.update(elt, prev.rect)) return false;
    elt.style.backgroundColor = this.color;
    return true;
  }

  eq(other: LayerMarker): boolean {
    return other instanceof TintMarker && other.color === this.color && other.rect.eq(this.rect);
  }
}

/** Somebody else's caret with their device name as a flag above it. */
class CaretMarker implements LayerMarker {
  constructor(
    readonly rect: RectangleMarker,
    readonly color: string,
    readonly name: string,
  ) {}

  draw(): HTMLElement {
    const elt = this.rect.draw();
    const info = elt.ownerDocument.createElement("div");
    info.className = "cm-ySelectionInfo";
    elt.appendChild(info);
    this.paint(elt);
    return elt;
  }

  update(elt: HTMLElement, prev: CaretMarker): boolean {
    if (!this.rect.update(elt, prev.rect)) return false;
    this.paint(elt);
    return true;
  }

  eq(other: LayerMarker): boolean {
    return other instanceof CaretMarker && other.color === this.color && other.name === this.name && other.rect.eq(this.rect);
  }

  private paint(elt: HTMLElement): void {
    elt.style.backgroundColor = this.color;
    const info = elt.firstElementChild as HTMLElement | null;
    if (info == null) return;
    info.style.backgroundColor = this.color;
    if (info.textContent !== this.name) info.textContent = this.name;
  }
}

class RemotePeersPlugin {
  peers: RemotePeer[] = [];
  private readonly awareness: Awareness;
  private readonly listener: (changes: { added: number[]; updated: number[]; removed: number[] }) => void;
  private frame: number | null = null;
  private timer: number | null = null;
  private destroyed = false;

  constructor(private readonly view: EditorView) {
    this.awareness = syncConfig(view.state).awareness;
    this.listener = ({ added, updated, removed }) => {
      const own = this.awareness.doc.clientID;
      if ([...added, ...updated, ...removed].some((id) => id !== own)) this.schedule();
    };
    this.awareness.on("change", this.listener);
    this.peers = this.readPeers(view.state);
  }

  destroy(): void {
    this.destroyed = true;
    this.awareness.off("change", this.listener);
    const win = this.view.dom.ownerDocument.defaultView ?? window;
    if (this.frame !== null) win.cancelAnimationFrame(this.frame);
    if (this.timer !== null) win.clearTimeout(this.timer);
  }

  update(update: ViewUpdate): void {
    this.publishOwnCursor(update);
    this.peers = this.readPeers(update.state);
  }

  /**
   * Redraws for remote cursor moves are bundled to one per frame, and held back while the keyboard is composing
   * (iOS predictive text, IMEs) - no transaction of ours lands in the middle of a word being typed.
   */
  private schedule(): void {
    if (this.destroyed || this.frame !== null || this.timer !== null) return;
    const win = this.view.dom.ownerDocument.defaultView ?? window;
    this.frame = win.requestAnimationFrame(() => {
      this.frame = null;
      if (this.destroyed) return;
      if (this.view.composing) {
        this.timer = win.setTimeout(() => {
          this.timer = null;
          this.schedule();
        }, 150);
        return;
      }
      this.view.dispatch({ annotations: [refresh.of(true)] });
    });
  }

  private publishOwnCursor(update: ViewUpdate): void {
    const { ytext, awareness } = syncConfig(update.state);
    const local = awareness.getLocalState() as AwarenessState | null;
    if (local == null) return;
    const hasFocus = update.view.hasFocus && update.view.dom.ownerDocument.hasFocus();
    const sel = hasFocus ? update.state.selection.main : null;
    if (sel != null) {
      const anchor = Y.createRelativePositionFromTypeIndex(ytext, sel.anchor);
      const head = Y.createRelativePositionFromTypeIndex(ytext, sel.head);
      const currentAnchor = local.cursor == null ? null : Y.createRelativePositionFromJSON(local.cursor.anchor);
      const currentHead = local.cursor == null ? null : Y.createRelativePositionFromJSON(local.cursor.head);
      if (local.cursor == null || !Y.compareRelativePositions(currentAnchor, anchor) || !Y.compareRelativePositions(currentHead, head)) {
        awareness.setLocalStateField("cursor", { anchor, head });
      }
    } else if (local.cursor != null) {
      // Not editing here any more (focus went elsewhere): take the cursor away instead of leaving it behind on the other devices.
      awareness.setLocalStateField("cursor", null);
    }
  }

  private readPeers(state: EditorState): RemotePeer[] {
    const { ytext, awareness } = syncConfig(state);
    const ydoc = ytext.doc as Y.Doc;
    const length = state.doc.length;
    // Positions come from another device and may be a moment ahead of our document.
    const clamp = (n: number) => Math.max(0, Math.min(n, length));
    const peers: RemotePeer[] = [];
    awareness.getStates().forEach((s, clientId: number) => {
      if (clientId === awareness.doc.clientID) return;
      const peer = s as AwarenessState;
      const cursor = peer.cursor;
      if (cursor == null || cursor.anchor == null || cursor.head == null) return;
      const anchor = Y.createAbsolutePositionFromRelativePosition(cursor.anchor, ydoc);
      const head = Y.createAbsolutePositionFromRelativePosition(cursor.head, ydoc);
      if (anchor == null || head == null || anchor.type !== ytext || head.type !== ytext) return;
      const color = hex(peer.user?.color, "#30bced");
      peers.push({
        anchor: clamp(anchor.index),
        head: clamp(head.index),
        name: typeof peer.user?.name === "string" && peer.user.name !== "" ? peer.user.name : "Anonymous",
        color,
        colorLight: hex(peer.user?.colorLight, `${color}33`),
      });
    });
    return peers;
  }
}

const peersPlugin = ViewPlugin.fromClass(RemotePeersPlugin);

const peersOf = (view: EditorView): RemotePeer[] => view.plugin(peersPlugin)?.peers ?? [];

const redraw = (update: ViewUpdate): boolean =>
  update.docChanged ||
  update.viewportChanged ||
  update.geometryChanged ||
  update.transactions.some((tr) => tr.annotation(refresh) === true);

/** Where a layer's (0, 0) is on screen - CodeMirror's own markers are measured from here too. */
const layerBase = (view: EditorView): { left: number; top: number } => {
  const rect = view.scrollDOM.getBoundingClientRect();
  return { left: rect.left - view.scrollDOM.scrollLeft * view.scaleX, top: rect.top - view.scrollDOM.scrollTop * view.scaleY };
};

/**
 * The same shapes the earlier mark/line decorations had: on the first and last line only the selected text,
 * every line in between across its full width.
 */
function selectionRects(view: EditorView, from: number, to: number): RectangleMarker[] {
  const doc = view.state.doc;
  const text = (a: number, b: number): readonly RectangleMarker[] => (b > a ? RectangleMarker.forRange(view, "cm-yRemoteSelection", EditorSelection.range(a, b)) : []);
  const startLine = doc.lineAt(from);
  const endLine = doc.lineAt(to);
  if (startLine.number === endLine.number) return [...text(from, to)];

  const rects = [...text(from, startLine.to), ...text(endLine.from, to)];
  const base = layerBase(view);
  for (const { from: visibleFrom, to: visibleTo } of view.visibleRanges) {
    const first = Math.max(startLine.number + 1, doc.lineAt(visibleFrom).number);
    const last = Math.min(endLine.number - 1, doc.lineAt(visibleTo).number);
    for (let n = first; n <= last; n++) {
      const { node } = view.domAtPos(doc.line(n).from);
      const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
      const line = element?.closest(".cm-line");
      if (line == null || !view.contentDOM.contains(line)) continue;
      const r = line.getBoundingClientRect();
      rects.push(new RectangleMarker("cm-yRemoteSelection", (r.left - base.left) / view.scaleX, (r.top - base.top) / view.scaleY, r.width / view.scaleX, r.height / view.scaleY));
    }
  }
  return rects;
}

/**
 * Tinted ranges. They lie above the text so that lines with a background of their own (code blocks, callouts)
 * can't hide them, and blend in (multiply on light, screen on dark themes, see styles.css) so the text reads
 * as if the tint were behind it - the way it looked when it was a background of the text itself.
 */
const selectionLayer = layer({
  above: true,
  class: "cm-yRemoteSelectionLayer",
  update: redraw,
  markers(view) {
    const markers: LayerMarker[] = [];
    for (const peer of peersOf(view)) {
      if (peer.anchor === peer.head) continue;
      const from = Math.min(peer.anchor, peer.head);
      const to = Math.max(peer.anchor, peer.head);
      for (const rect of selectionRects(view, from, to)) markers.push(new TintMarker(rect, peer.colorLight));
    }
    return markers;
  },
});

const caretLayer = layer({
  above: true,
  class: "cm-yRemoteCaretLayer",
  update: redraw,
  markers(view) {
    const markers: LayerMarker[] = [];
    for (const peer of peersOf(view)) {
      // Keep the caret outside of the remote selection, on the side it was extended to.
      const caret = EditorSelection.cursor(peer.head, peer.head > peer.anchor ? -1 : 1);
      for (const rect of RectangleMarker.forRange(view, "cm-ySelectionCaret", caret)) markers.push(new CaretMarker(rect, peer.color, peer.name));
    }
    return markers;
  },
});

const theme = EditorView.baseTheme({
  ".cm-yRemoteSelectionLayer, .cm-yRemoteCaretLayer": {
    pointerEvents: "none",
  },
  ".cm-yRemoteCaretLayer": {
    zIndex: "101",
  },
  ".cm-yRemoteSelection": {
    pointerEvents: "none",
  },
  ".cm-ySelectionCaret": {
    width: "2px",
    marginLeft: "-1px",
    pointerEvents: "none",
  },
  ".cm-ySelectionInfo": {
    position: "absolute",
    top: "-1.5em",
    left: "0",
    fontStyle: "normal",
    lineHeight: "normal",
    userSelect: "none",
    color: "white",
    whiteSpace: "nowrap",
    pointerEvents: "none",
  },
});

export const remoteSelections: Extension = [theme, peersPlugin, selectionLayer, caretLayer];
