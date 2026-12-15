import type { Battery, GitStatus } from "../backend/api";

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
  private sessionEl: HTMLElement;
  private batteryEl: HTMLSpanElement;
  private clockEl: HTMLSpanElement;
  private flashEl: HTMLSpanElement;
  private flashTimer = 0;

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
    // The session has no desktop, so the time and battery live here, small
    // and muted. Brief confirmations (brightness, exported to ...) replace
    // them for a moment.
    this.sessionEl = document.createElement("div");
    this.sessionEl.className = "session";
    this.flashEl = document.createElement("span");
    this.flashEl.className = "session-flash";
    this.flashEl.setAttribute("role", "status");
    this.batteryEl = document.createElement("span");
    this.batteryEl.className = "battery";
    this.batteryEl.hidden = true;
    this.clockEl = document.createElement("span");
    this.clockEl.className = "clock";
    this.sessionEl.append(this.flashEl, this.batteryEl, this.clockEl);
    right.append(this.gitEl, this.statusEl, this.sessionEl);

    this.el.append(left, search, right);
    this.tick();
  }

  private tick(): void {
    const now = new Date();
    this.clockEl.textContent = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    this.clockEl.title = now.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    // Wake on the next minute boundary.
    window.setTimeout(() => this.tick(), 60_000 - (Date.now() % 60_000) + 50);
  }

  /** Shows the battery, or hides it on a machine without one. */
  setBattery(battery: Battery | null): void {
    this.batteryEl.hidden = !battery;
    if (!battery) return;
    const low = battery.percent <= 15 && !battery.charging;
    this.batteryEl.dataset.low = String(low);
    this.batteryEl.title = `Battery ${battery.percent}%${battery.charging ? ", charging" : ""}`;
    const fill = Math.max(1, Math.round((battery.percent / 100) * 12));
    this.batteryEl.innerHTML =
      `<svg width="18" height="10" viewBox="0 0 18 10" aria-hidden="true">` +
      `<rect x="0.5" y="0.5" width="15" height="9" rx="2" fill="none" stroke="currentColor"/>` +
      `<rect x="16" y="3" width="1.5" height="4" rx="0.5" fill="currentColor"/>` +
      `<rect x="2" y="2" width="${fill}" height="6" rx="1" fill="currentColor"/>` +
      (battery.charging ? `<path d="M8.5 1.5 6 5.2h2.4L7.4 8.5 10.2 4.6H7.8z" fill="var(--surface)"/>` : "") +
      `</svg><span>${battery.percent}%</span>`;
  }

  /** A short confirmation in place of the clock, e.g. "Brightness 60%". */
  flash(text: string, ms = 2500): void {
    this.flashEl.textContent = text;
    this.flashEl.title = text;
    this.sessionEl.dataset.flash = "true";
    window.clearTimeout(this.flashTimer);
    this.flashTimer = window.setTimeout(() => {
      this.sessionEl.dataset.flash = "false";
      this.flashEl.textContent = "";
    }, ms);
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
