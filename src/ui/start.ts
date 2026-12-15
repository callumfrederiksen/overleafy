import type { ProjectSummary } from "../backend/api";

export interface StartCallbacks {
  onOpen(root: string): unknown;
  onNew(): unknown;
  onOpenPath(): unknown;
  onImport(): unknown;
  onClone(): unknown;
}

/**
 * What the session shows with no project open: recent projects and ways to
 * start one, and nothing else. Arrow keys move, Enter opens.
 */
export function renderStart(projects: ProjectSummary[], callbacks: StartCallbacks): HTMLElement {
  const el = document.createElement("section");
  el.className = "start";
  const inner = document.createElement("div");
  inner.className = "start-inner";

  const title = document.createElement("h1");
  title.textContent = "Overleafy";
  inner.append(title);

  const actions: { label: string; detail: string; run: () => unknown }[] = [
    { label: "New project", detail: "Ctrl+N", run: callbacks.onNew },
    { label: "Open a folder", detail: "Ctrl+O", run: callbacks.onOpenPath },
    { label: "Import a folder or .zip (USB, Downloads, Overleaf)", detail: "Ctrl+I", run: callbacks.onImport },
    { label: "Clone from Git", detail: "Ctrl+L", run: callbacks.onClone },
  ];
  inner.append(section("Start", actions.map((a) => button(a.label, a.detail, a.run, "kbd"))));

  if (projects.length) {
    inner.append(
      section(
        "Recent projects",
        projects.map((p) => button(p.name, p.root, () => callbacks.onOpen(p.root), "path")),
      ),
    );
  }

  const hint = document.createElement("p");
  hint.className = "start-hint";
  hint.innerHTML = `<span class="kbd">↑ ↓</span> move · <span class="kbd">Enter</span> open · <span class="kbd">Ctrl+K</span> all commands`;
  inner.append(hint);
  el.append(inner);

  el.addEventListener("keydown", (event) => {
    const buttons = [...el.querySelectorAll<HTMLButtonElement>(".start-list button")];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") buttons[Math.min(index + 1, buttons.length - 1)]?.focus();
    else if (event.key === "ArrowUp") buttons[Math.max(index - 1, 0)]?.focus();
    else return;
    event.preventDefault();
  });
  // Focus the most recent project, or "New project" on first run.
  queueMicrotask(() => {
    const buttons = el.querySelectorAll<HTMLButtonElement>(".start-list button");
    (buttons[projects.length ? actions.length : 0] ?? buttons[0])?.focus();
  });
  return el;
}

function section(heading: string, items: HTMLElement[]): HTMLElement {
  const wrap = document.createElement("div");
  const h = document.createElement("h2");
  h.textContent = heading;
  const list = document.createElement("ul");
  list.className = "start-list";
  for (const item of items) {
    const li = document.createElement("li");
    li.append(item);
    list.append(li);
  }
  wrap.append(h, list);
  return wrap;
}

function button(label: string, detail: string, run: () => unknown, detailClass: string): HTMLButtonElement {
  const b = document.createElement("button");
  const l = document.createElement("span");
  l.textContent = label;
  const d = document.createElement("span");
  d.className = detailClass;
  // The path is shown right-to-left so it truncates from the start; wrap it
  // in an LTR isolate so slashes stay in order.
  d.innerHTML = "";
  d.append(detailClass === "path" ? `⁦${detail}⁩` : detail);
  b.append(l, d);
  b.addEventListener("click", () => void run());
  return b;
}
