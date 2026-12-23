/**
 * The files this device leaves out because they are too large: over the limit for phones and tablets ("device") or over
 * the file limit of the account ("account"). Remembered per device across restarts, so the user is told about a file
 * once and not on every start, and a file the server refused is not sent again just to be refused again. The settings tab
 * lists them. No Obsidian dependency.
 */
export type SkipReason = "device" | "account";

export interface SkippedFile {
  path: string;
  size: number;
  reason: SkipReason;
  /** The limit (bytes) it is over. */
  limit: number;
  /** The server's id, for a file that is on the server but not fetched. */
  fileId?: string;
  /** The user was told. Set when the notice is really shown: an app closed right before that tells it on the next start. */
  told?: boolean;
}

export class SkippedFiles {
  private readonly files = new Map<string, SkippedFile>();
  /** Paths seen since `startRun` (null: no full sync is going). */
  private seen: Set<string> | null = null;

  /** `tell`: the user does not know about this file yet (called on every sync until `markTold`). */
  constructor(
    stored: unknown,
    private readonly save: (files: SkippedFile[]) => void,
    private readonly tell: (file: SkippedFile) => void = () => undefined,
  ) {
    if (Array.isArray(stored)) for (const file of stored) if (isSkippedFile(file)) this.files.set(file.path, file);
  }

  /** Returns true when the file was not left out for this reason before. */
  add(file: SkippedFile): boolean {
    this.seen?.add(file.path);
    const known = this.files.get(file.path);
    const isNew = known?.reason !== file.reason;
    const told = !isNew && known?.told === true;
    if (!known || isNew || known.size !== file.size || known.limit !== file.limit || known.fileId !== file.fileId) {
      this.files.set(file.path, { ...file, ...(told ? { told } : {}) });
      this.save(this.list());
    }
    if (!told) this.tell(file);
    return isNew;
  }

  markTold(paths: Iterable<string>): void {
    for (const path of paths) {
      const file = this.files.get(path);
      if (file) this.files.set(path, { ...file, told: true });
    }
    this.save(this.list());
  }

  get(path: string): SkippedFile | undefined {
    return this.files.get(path);
  }

  /** The file is synced, renamed or gone. */
  remove(path: string): void {
    if (this.files.delete(path)) this.save(this.list());
  }

  removeById(fileId: string): void {
    for (const file of [...this.files.values()]) if (file.fileId === fileId) this.remove(file.path);
  }

  /** A full sync looks at every file: what it did not skip again by its end is no longer skipped. */
  startRun(): void {
    this.seen = new Set();
  }

  endRun(complete: boolean): void {
    const seen = this.seen;
    this.seen = null;
    if (complete && seen) for (const path of [...this.files.keys()]) if (!seen.has(path)) this.remove(path);
  }

  /** Sorted by path. */
  list(): SkippedFile[] {
    return [...this.files.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  get size(): number {
    return this.files.size;
  }
}

function isSkippedFile(value: unknown): value is SkippedFile {
  if (typeof value !== "object" || value === null) return false;
  const file = value as Record<string, unknown>;
  return typeof file.path === "string" && typeof file.size === "number" && typeof file.limit === "number" && (file.reason === "device" || file.reason === "account");
}
