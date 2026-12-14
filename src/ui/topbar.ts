import type { GitStatus } from "../backend/api";

export type CompileState = "idle" | "busy" | "ok" | "warning" | "error";

export interface TabInfo {
  path: string;
  dirty: boolean;
  errors: number;
  warnings: number;
}

export interface TopBarCallbacks {
  onTab(path: string): void;
  onSearch(): void;
  onGit(): void;
  onStatus(): void;
}

/**
 * The one top bar: project name and file tabs on the left, command search
 * in the middle, Git state and compile status on the right. Nothing else
 * is permanent on screen.
 */
export class TopBar {
  readonly el: HTMLElement;
  private nameEl: HTMLSpanElement;
  private tabsEl: HTMLElement;
  private gitEl: HTMLButtonElement;
  private statusEl: HTMLButtonElement;

  constructor(callbacks: TopBarCallbacks) {
    this.el = document.createElement("header");
    this.el.className = "topbar";

    const left = document.createElement("div");
    left.className = "topbar-left";
    this.nameEl = document.createElement("span");
    this.nameEl.className = "project-name";
    this.tabsEl = document.createElement("nav");
    this.tabsEl.className = "tabs";
    this.tabsEl.setAttribute("role", "tablist");
    this.tabsEl.setAttribute("aria-label", "Open files");
    this.tabsEl.addEventListener("click", (event) => {
      const tab = (event.target as HTMLElement).closest<HTMLElement>(".tab");
      if (tab?.dataset.path) callbacks.onTab(tab.dataset.path);
    });
    left.append(this.nameEl, this.tabsEl);

    const search = document.createElement("button");
    search.className = "search-box";
    search.innerHTML = `<span>Search commands or files</span><span class="kbd">Ctrl+K</span>`;
    search.addEventListener("click", callbacks.onSearch);

    const right = document.createElement("div");
    right.className = "topbar-right";
    this.gitEl = document.createElement("button");
    this.gitEl.className = "git-state";
    this.gitEl.title = "History (Ctrl+G)";
    this.gitEl.addEventListener("click", callbacks.onGit);
    this.statusEl = document.createElement("button");
    this.statusEl.className = "compile-status";
    this.statusEl.title = "Next problem (F8)";
    this.statusEl.setAttribute("aria-live", "polite");
    this.statusEl.addEventListener("click", callbacks.onStatus);
    right.append(this.gitEl, this.statusEl);

    this.el.append(left, search, right);
  }

  setProject(name: string): void {
    this.nameEl.textContent = name;
  }

  setTabs(tabs: TabInfo[], active: string | null): void {
    this.tabsEl.replaceChildren(
      ...tabs.map((tab) => {
        const el = document.createElement("button");
        el.className = "tab";
        el.dataset.path = tab.path;
        el.setAttribute("role", "tab");
        el.setAttribute("aria-selected", String(tab.path === active));
        el.title = tab.path;
        const name = document.createElement("span");
        name.textContent = tab.path.split("/").pop() ?? tab.path;
        el.append(name);
        if (tab.errors || tab.warnings) {
          const badge = document.createElement("span");
          badge.className = `problems ${tab.errors ? "error" : "warning"}`;
          badge.textContent = String(tab.errors || tab.warnings);
          badge.setAttribute("aria-label", tab.errors ? `${tab.errors} errors` : `${tab.warnings} warnings`);
          el.append(badge);
        }
        if (tab.dirty) {
          const dot = document.createElement("span");
          dot.className = "dirty";
          dot.setAttribute("aria-label", "unsaved");
          el.append(dot);
        }
        return el;
      }),
    );
    this.tabsEl.querySelector('[aria-selected="true"]')?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }

  setGit(status: GitStatus | null): void {
    if (!status) {
      this.gitEl.textContent = "";
      return;
    }
    const parts = [status.branch];
    parts.push(status.changes === 0 ? "saved" : `${status.changes} change${status.changes === 1 ? "" : "s"}`);
    if (status.ahead) parts.push(`↑${status.ahead}`);
    if (status.behind) parts.push(`↓${status.behind}`);
    this.gitEl.textContent = parts.join(" · ");
  }

  setCompile(state: CompileState, text: string): void {
    this.statusEl.dataset.state = state;
    this.statusEl.textContent = text;
  }
}
