import type { Backend, DirEntry, Place } from "../backend/api";
import { showError } from "./feedback";
import type { Palette, PaletteItem } from "./palette";

/**
 * Browsing the machine from the palette: there is no file manager in the
 * session, so exporting and importing go through this. Places (Documents,
 * Downloads, USB drives) first, then folders. Enter opens a folder,
 * Backspace goes up, typing filters, and a typed path (~/x or /x) jumps.
 */
export interface BrowseOptions {
  /** What the browse is for, shown as the prompt, e.g. "Export PDF to". */
  title: string;
  /** Start in this folder instead of the places list. */
  startAt?: string | null;
  /** Pick a folder: shows "Save here" in every folder. */
  pickFolder?: (dir: string, drive: Place | null) => unknown;
  /** Label for the pick-folder item. */
  pickFolderLabel?: string;
  /** Pick a file: called with the absolute path; return true to keep browsing. */
  pickFile?: (path: string, entry: DirEntry) => unknown;
  /** Which files can be chosen; the others are shown muted for context. */
  accept?: RegExp;
  /** Folders can be chosen as a whole (import a folder, open a project). */
  pickWholeFolder?: { label: (name: string) => string; run: (dir: string) => unknown };
}

export class Browser {
  /** The drive being browsed, so a pick can offer to eject it. */
  private drive: Place | null = null;
  private places: Place[] = [];

  constructor(
    private backend: Backend,
    private palette: Palette,
    private onClose: () => void,
  ) {}

  async open(options: BrowseOptions): Promise<void> {
    if (options.startAt) {
      this.places = await this.backend.listPlaces().catch(() => []);
      this.drive = this.places.find((p) => p.kind === "drive" && p.path && options.startAt!.startsWith(p.path)) ?? null;
      const ok = await this.showDir(options, options.startAt);
      if (ok) return;
    }
    await this.showPlaces(options);
  }

  private async showPlaces(options: BrowseOptions): Promise<void> {
    this.places = await this.backend.listPlaces().catch(() => []);
    this.drive = null;
    const items: PaletteItem[] = [];
    for (const place of this.places) {
      if (place.kind === "drive") {
        items.push({
          label: place.label,
          detail: place.path ? `USB${place.size ? ` · ${place.size}` : ""}` : "USB · not open yet",
          navigates: true,
          run: () => this.enterDrive(options, place),
        });
      } else {
        items.push({ label: place.label, detail: tildify(place.path), navigates: true, run: () => this.enter(options, place.path) });
      }
    }
    for (const drive of this.places.filter((p) => p.kind === "drive" && p.path && p.device)) {
      items.push({ label: `Eject ${drive.label}`, detail: "safe to unplug", run: () => this.eject(drive, options) });
    }
    if (!this.places.some((p) => p.kind === "drive")) {
      items.push({
        label: "Plug in a USB drive, then press Enter here",
        muted: true,
        run: () => this.showPlaces(options),
      });
    }
    this.palette.open(
      {
        placeholder: `${options.title}: choose a place, or type a path`,
        heading: options.title,
        items,
        onSubmitText: (text) => this.jump(options, text),
      },
      this.onClose,
    );
  }

  private async enterDrive(options: BrowseOptions, drive: Place): Promise<void> {
    let path = drive.path;
    if (!path && drive.device) {
      try {
        path = await this.backend.mountDrive(drive.device);
      } catch (e) {
        showError(String(e instanceof Error ? e.message : e));
        await this.showPlaces(options);
        return;
      }
    }
    this.drive = { ...drive, path };
    await this.showDir(options, path);
  }

  private async enter(options: BrowseOptions, dir: string): Promise<void> {
    if (!(await this.showDir(options, dir))) await this.showPlaces(options);
  }

  private async eject(drive: Place, options: BrowseOptions): Promise<void> {
    try {
      await this.backend.ejectDrive(drive.device!);
      this.palette.close();
      this.flash?.(`${drive.label} can be unplugged`);
    } catch (e) {
      showError(`Could not eject ${drive.label}: ${e instanceof Error ? e.message : e}. Close anything using it and try again.`);
      await this.showPlaces(options);
    }
  }

  /** Set by the app to show "safe to unplug" and similar confirmations. */
  flash?: (text: string) => void;

  private async jump(options: BrowseOptions, text: string): Promise<void> {
    if (!text) return this.showPlaces(options);
    if (text.startsWith("/") || text.startsWith("~")) {
      if (!(await this.showDir(options, text))) await this.showPlaces(options);
      return;
    }
    await this.showPlaces(options);
  }

  /** Lists a folder. Returns false (after an error toast) if it cannot. */
  private async showDir(options: BrowseOptions, dir: string): Promise<boolean> {
    let entries: DirEntry[];
    try {
      entries = await this.backend.listDir(dir);
    } catch (e) {
      showError(String(e instanceof Error ? e.message : e));
      return false;
    }
    const items: PaletteItem[] = [];
    if (options.pickFolder) {
      items.push({
        label: options.pickFolderLabel ?? "Save here",
        detail: "Enter",
        run: () => options.pickFolder!(dir, this.drive),
      });
    }
    if (options.pickWholeFolder) {
      const name = dir.replace(/\/+$/, "").split("/").pop() || dir;
      items.push({ label: options.pickWholeFolder.label(name), run: () => options.pickWholeFolder!.run(dir) });
    }
    for (const entry of entries) {
      if (entry.isDir) {
        items.push({ label: `${entry.name}/`, navigates: true, run: () => this.enter(options, entry.path) });
        continue;
      }
      const acceptable = !!options.pickFile && (!options.accept || options.accept.test(entry.name));
      items.push({
        label: entry.name,
        detail: formatSize(entry.size),
        muted: !acceptable,
        run: async () => {
          if (!acceptable) {
            await this.showDir(options, dir);
            return;
          }
          const keepGoing = await options.pickFile!(entry.path, entry);
          if (keepGoing === true) await this.showDir(options, dir);
        },
      });
    }
    if (!entries.length) items.push({ label: "This folder is empty", muted: true, run: () => this.showDir(options, dir) });

    const parent = parentOf(dir);
    const atPlaceRoot = this.places.some((p) => p.path === dir) || parent === dir;
    this.palette.open(
      {
        placeholder: "Filter, or type a path · Backspace goes up",
        heading: `${options.title} · ${tildify(dir)}`,
        items,
        onSubmitText: (text) => this.jump(options, text),
        onBack: () => (atPlaceRoot ? this.showPlaces(options) : this.enter(options, parent)),
      },
      this.onClose,
    );
    return true;
  }
}

export function parentOf(dir: string): string {
  const trimmed = dir.replace(/\/+$/, "");
  const i = trimmed.lastIndexOf("/");
  return i <= 0 ? "/" : trimmed.slice(0, i);
}

let home = "";
/** Lets paths show as ~/Documents. Set once from a known home path. */
export function setHome(path: string): void {
  home = path.replace(/\/+$/, "");
}

export function tildify(path: string): string {
  if (home && (path === home || path.startsWith(`${home}/`))) return `~${path.slice(home.length)}`;
  return path;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** Joins a folder and a file name typed by the user, refusing slashes in the name. */
export function joinName(dir: string, name: string): string {
  return `${dir.replace(/\/+$/, "")}/${name}`;
}

/** A safe file name from a project name: "My thesis" stays, "a/b" becomes "a-b". */
export function safeFileName(name: string): string {
  return name.replace(/[/\\:*?"<>|\u0000-\u001f]/g, "-").trim() || "document";
}
