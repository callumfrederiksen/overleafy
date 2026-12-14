import type { Backend, Commit } from "../backend/api";

export interface HistoryCallbacks {
  onRestore(commit: Commit): unknown;
  onPush(): unknown;
  onPull(): unknown;
  onClose(): void;
}

/**
 * The Git history overlay (Ctrl+G): versions on the left, the selected
 * version's diff on the right. It covers the workspace while open and is
 * gone when closed, so it adds no permanent chrome.
 */
export class HistoryOverlay {
  private el: HTMLDivElement | null = null;
  private commits: Commit[] = [];
  private selected = 0;
  private listEl!: HTMLUListElement;
  private diffEl!: HTMLDivElement;
  private loadToken = 0;

  constructor(
    private backend: Backend,
    private callbacks: HistoryCallbacks,
  ) {}

  get isOpen(): boolean {
    return this.el !== null;
  }

  async open(): Promise<void> {
    if (this.el) return;
    const el = document.createElement("div");
    el.className = "overlay";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", "History");
    el.tabIndex = -1;

    const header = document.createElement("div");
    header.className = "overlay-header";
    header.innerHTML = `
      <span class="overlay-title">History</span>
      <span class="overlay-keys">
        <span><span class="kbd">↑ ↓</span> versions</span>
        <span><span class="kbd">R</span> restore</span>
        <span><span class="kbd">P</span> push</span>
        <span><span class="kbd">L</span> pull</span>
        <span><span class="kbd">Esc</span> close</span>
      </span>`;

    this.listEl = document.createElement("ul");
    this.listEl.className = "commit-list";
    this.listEl.setAttribute("role", "listbox");
    this.listEl.setAttribute("aria-label", "Versions");
    this.diffEl = document.createElement("div");
    this.diffEl.className = "diff";
    this.diffEl.setAttribute("aria-label", "Changes in this version");

    el.append(header, this.listEl, this.diffEl);
    document.body.append(el);
    this.el = el;
    el.addEventListener("keydown", (event) => this.onKey(event));
    el.focus();

    this.commits = await this.backend.gitLog(200);
    this.selected = 0;
    this.renderList();
    await this.showDiff();
  }

  close(): void {
    if (!this.el) return;
    this.el.remove();
    this.el = null;
    this.callbacks.onClose();
  }

  /** Reloads the list after a commit, restore or pull. */
  async refresh(): Promise<void> {
    if (!this.el) return;
    this.commits = await this.backend.gitLog(200);
    this.selected = Math.min(this.selected, Math.max(this.commits.length - 1, 0));
    this.renderList();
    await this.showDiff();
  }

  private onKey(event: KeyboardEvent): void {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const key = event.key;
    if (key === "Escape") this.close();
    else if (key === "ArrowDown" || key === "j") this.select(this.selected + 1);
    else if (key === "ArrowUp" || key === "k") this.select(this.selected - 1);
    else if (key === "Home") this.select(0);
    else if (key === "End") this.select(this.commits.length - 1);
    else if (key === "r" || key === "R") {
      const commit = this.commits[this.selected];
      if (commit) void this.callbacks.onRestore(commit);
    } else if (key === "p" || key === "P") void this.callbacks.onPush();
    else if (key === "l" || key === "L") void this.callbacks.onPull();
    else if (key === "PageDown") this.diffEl.scrollBy({ top: this.diffEl.clientHeight * 0.8 });
    else if (key === "PageUp") this.diffEl.scrollBy({ top: -this.diffEl.clientHeight * 0.8 });
    else return;
    event.preventDefault();
  }

  private select(index: number): void {
    if (!this.commits.length) return;
    this.selected = Math.min(Math.max(index, 0), this.commits.length - 1);
    this.renderList();
    void this.showDiff();
  }

  private renderList(): void {
    this.listEl.replaceChildren(
      ...this.commits.map((commit, index) => {
        const li = document.createElement("li");
        li.className = "commit";
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", String(index === this.selected));
        const subject = document.createElement("span");
        subject.className = "subject";
        subject.textContent = commit.subject;
        const when = document.createElement("span");
        when.className = "when";
        when.textContent = relativeTime(commit.time);
        when.title = new Date(commit.time).toLocaleString();
        const meta = document.createElement("span");
        meta.className = "meta";
        meta.textContent = `${commit.shortHash} · ${commit.author}`;
        li.append(subject, when, meta);
        li.addEventListener("click", () => this.select(index));
        return li;
      }),
    );
    this.listEl.children[this.selected]?.scrollIntoView({ block: "nearest" });
  }

  private async showDiff(): Promise<void> {
    const commit = this.commits[this.selected];
    const token = ++this.loadToken;
    if (!commit) {
      this.diffEl.textContent = "No versions yet. Ctrl+S saves one.";
      return;
    }
    const patch = await this.backend.gitShow(commit.hash);
    if (token !== this.loadToken) return;
    this.diffEl.replaceChildren(...renderPatch(patch));
    this.diffEl.scrollTop = 0;
  }
}

export function renderPatch(patch: string): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const line of patch.split("\n")) {
    if (/^(index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|old mode|new mode)/.test(line)) continue;
    const div = document.createElement("div");
    if (line.startsWith("diff --git")) {
      div.className = "file";
      div.textContent = line.replace(/^diff --git a\/(.*) b\/.*$/, "$1");
    } else if (line.startsWith("@@")) {
      div.className = "hunk";
      div.textContent = line.replace(/^(@@[^@]*@@).*$/, "$1");
    } else if (line.startsWith("+")) {
      div.className = "add";
      div.textContent = line;
    } else if (line.startsWith("-")) {
      div.className = "del";
      div.textContent = line;
    } else {
      div.className = "ctx";
      div.textContent = line || " ";
    }
    out.push(div);
  }
  if (!out.some((d) => d.className !== "ctx")) {
    const empty = document.createElement("div");
    empty.className = "ctx";
    empty.textContent = "No text changes in this version.";
    return [empty];
  }
  return out;
}

export function relativeTime(time: number, now = Date.now()): string {
  const seconds = Math.round((now - time) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days} d ago`;
  return new Date(time).toLocaleDateString();
}
