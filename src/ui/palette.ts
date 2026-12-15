import { fuzzy } from "./fuzzy";

export interface PaletteItem {
  label: string;
  detail?: string;
  /** Dimmed, e.g. a file that cannot be chosen here but shows context. */
  muted?: boolean;
  run(): unknown;
}

export interface PaletteOptions {
  placeholder: string;
  /** Items to filter. Omit for a plain text prompt. */
  items?: PaletteItem[];
  /** Called with the typed text when Enter is pressed and nothing is selected (or in prompt mode). */
  onSubmitText?(text: string): unknown;
  initialText?: string;
  /** A muted line above the input, e.g. the folder being browsed. */
  heading?: string;
  /** Hides what is typed (Wi-Fi passwords). */
  password?: boolean;
  /** Backspace in an empty input, e.g. up one folder. */
  onBack?(): unknown;
  /**
   * Live results instead of fuzzy-filtering items, e.g. find in files: called
   * with the typed text on every change, results shown in the order given.
   */
  search?(query: string): PaletteItem[];
}

const MAX_RESULTS = 60;

/**
 * The floating command palette. Used for commands (Ctrl+K), files (Ctrl+P)
 * and short text prompts such as a commit message. It floats over the
 * editor only while open and closes on Escape or a click outside.
 */
export class Palette {
  private scrim: HTMLDivElement | null = null;
  private onClose: (() => void) | null = null;

  /**
   * @param anchor The element the palette centres over (the editor pane);
   *   when it is hidden or detached the palette centres on the screen.
   */
  constructor(private anchor: () => HTMLElement | null) {}

  get isOpen(): boolean {
    return this.scrim !== null;
  }

  close(): void {
    if (!this.scrim) return;
    this.scrim.remove();
    this.scrim = null;
    const done = this.onClose;
    this.onClose = null;
    done?.();
  }

  open(options: PaletteOptions, onClose?: () => void): void {
    this.close();
    this.onClose = onClose ?? null;

    const scrim = document.createElement("div");
    scrim.className = "palette-scrim";
    const box = document.createElement("div");
    box.className = "palette";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", options.placeholder);
    const input = document.createElement("input");
    input.type = options.password ? "password" : "text";
    input.placeholder = options.placeholder;
    input.spellcheck = false;
    input.setAttribute("autocomplete", "off");
    input.value = options.initialText ?? "";
    const list = document.createElement("ul");
    list.className = "palette-list";
    list.setAttribute("role", "listbox");
    list.id = "palette-list";
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-controls", list.id);
    input.setAttribute("aria-expanded", "true");
    if (options.heading) {
      const heading = document.createElement("div");
      heading.className = "palette-heading";
      // Paths truncate from the start (rtl); the isolate keeps slashes in order.
      heading.textContent = `\u2066${options.heading}\u2069`;
      box.append(heading);
    }
    box.append(input);
    if (options.items || options.search) box.append(list);
    scrim.append(box);
    document.body.append(scrim);
    const anchor = this.anchor();
    const rect = anchor?.isConnected ? anchor.getBoundingClientRect() : null;
    if (rect && rect.width > 0) box.style.left = `${rect.left + rect.width / 2}px`;
    this.scrim = scrim;

    let shown: PaletteItem[] = [];
    let selected = 0;

    const render = () => {
      if (!options.items && !options.search) return;
      const query = input.value.trim();
      const scored = options.search
        ? options.search(input.value).slice(0, MAX_RESULTS).map((item) => ({ item, match: { score: 0, positions: [] as number[] } }))
        : options
            .items!.map((item) => ({ item, match: fuzzy(query, item.label) }))
            .filter((x) => x.match !== null)
            .sort((a, b) => (query ? b.match!.score - a.match!.score : 0))
            .slice(0, MAX_RESULTS);
      shown = scored.map((x) => x.item);
      selected = Math.min(selected, Math.max(shown.length - 1, 0));
      list.replaceChildren();
      if (!shown.length) {
        const empty = document.createElement("li");
        empty.className = "palette-empty";
        empty.textContent = options.search
          ? query
            ? "No matches"
            : "Type to search every file"
          : options.onSubmitText && query
            ? `Press Enter to use "${query}"`
            : "No matches";
        list.append(empty);
        return;
      }
      scored.forEach(({ item, match }, index) => {
        const li = document.createElement("li");
        li.className = item.muted ? "palette-item muted" : "palette-item";
        li.setAttribute("role", "option");
        li.id = `palette-option-${index}`;
        li.setAttribute("aria-selected", String(index === selected));
        const label = document.createElement("span");
        label.className = "label";
        label.append(highlight(item.label, match!.positions));
        li.append(label);
        if (item.detail) {
          const detail = document.createElement("span");
          detail.className = "detail kbd";
          detail.textContent = item.detail;
          li.append(detail);
        }
        li.addEventListener("mousedown", (event) => {
          event.preventDefault();
          selected = index;
          choose();
        });
        list.append(li);
      });
      input.setAttribute("aria-activedescendant", `palette-option-${selected}`);
      list.children[selected]?.scrollIntoView({ block: "nearest" });
    };

    const choose = () => {
      const item = shown[selected];
      const text = input.value.trim();
      this.close();
      if (item) void item.run();
      else if (options.onSubmitText) void options.onSubmitText(text);
    };

    input.addEventListener("input", () => {
      selected = 0;
      render();
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        this.close();
      } else if (event.key === "Backspace" && input.value === "" && options.onBack) {
        event.preventDefault();
        const back = options.onBack;
        this.close();
        void back();
      } else if (event.key === "Enter") {
        event.preventDefault();
        if (!options.items && !options.search) {
          const text = input.value.trim();
          this.close();
          void options.onSubmitText?.(text);
        } else choose();
      } else if (event.key === "ArrowDown" || (event.ctrlKey && event.key === "n")) {
        event.preventDefault();
        selected = Math.min(selected + 1, shown.length - 1);
        render();
      } else if (event.key === "ArrowUp" || (event.ctrlKey && event.key === "p" && !event.shiftKey && shown.length)) {
        event.preventDefault();
        selected = Math.max(selected - 1, 0);
        render();
      }
    });
    scrim.addEventListener("mousedown", (event) => {
      if (event.target === scrim) this.close();
    });

    render();
    input.focus();
    input.select();
  }
}

function highlight(text: string, positions: number[]): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const set = new Set(positions);
  let run = "";
  let marked = false;
  const flush = () => {
    if (!run) return;
    if (marked) {
      const mark = document.createElement("mark");
      mark.textContent = run;
      fragment.append(mark);
    } else fragment.append(run);
    run = "";
  };
  for (let i = 0; i < text.length; i++) {
    const isMarked = set.has(i);
    if (isMarked !== marked) {
      flush();
      marked = isMarked;
    }
    run += text[i];
  }
  flush();
  return fragment;
}
