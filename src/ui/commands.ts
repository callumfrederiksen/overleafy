/**
 * Every user action is a command: it has a title, optionally a key, and
 * shows up in the command palette. Keys are handled here, in the capture
 * phase, so they work the same in the editor, the PDF pane and Vim mode.
 */

export interface Command {
  id: string;
  title: string;
  /** Display form, e.g. "Ctrl+Shift+S". "Ctrl" also matches Cmd on macOS. */
  key?: string;
  /** Extra keys that trigger the command but are not shown. */
  altKeys?: string[];
  run(): unknown;
  /** Hidden from the palette and keys when this returns false. */
  when?(): boolean;
}

interface ParsedKey {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  key: string;
}

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

export function parseKey(spec: string): ParsedKey {
  // Split on "+" but keep a trailing "+" or "=" as the key itself.
  const parts = spec.split(/\+(?!$)/);
  const key = parts.pop()!.toLowerCase();
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  return { ctrl: mods.has("ctrl"), shift: mods.has("shift"), alt: mods.has("alt"), key };
}

function eventKey(event: KeyboardEvent): string {
  // Use the physical key for letters and digits, so Shift and Alt (and
  // non-US layouts) do not change which command a chord means.
  const code = event.code;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (code === "Equal") return "=";
  if (code === "Minus") return "-";
  if (code === "Backslash") return "\\";
  if (code === "Backquote") return "`";
  const key = event.key.toLowerCase();
  return key === " " ? "space" : key;
}

export function matches(event: KeyboardEvent, spec: string): boolean {
  const want = parseKey(spec);
  const ctrl = event.ctrlKey || (isMac && event.metaKey);
  if (ctrl !== want.ctrl || event.shiftKey !== want.shift || event.altKey !== want.alt) return false;
  return eventKey(event) === want.key;
}

export class CommandRegistry {
  private commands = new Map<string, Command>();

  add(...commands: Command[]): void {
    for (const command of commands) this.commands.set(command.id, command);
  }

  get(id: string): Command | undefined {
    return this.commands.get(id);
  }

  available(): Command[] {
    return [...this.commands.values()].filter((c) => !c.when || c.when());
  }

  run(id: string): void {
    const command = this.commands.get(id);
    if (command && (!command.when || command.when())) void command.run();
  }

  /** Runs the command bound to this key event, if any. */
  handleKey(event: KeyboardEvent): boolean {
    for (const command of this.available()) {
      const keys = [command.key, ...(command.altKeys ?? [])].filter(Boolean) as string[];
      if (keys.some((k) => matches(event, k))) {
        event.preventDefault();
        event.stopPropagation();
        void command.run();
        return true;
      }
    }
    return false;
  }
}
