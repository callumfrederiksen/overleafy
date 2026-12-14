import { describe, expect, it } from "vitest";
import { matches, parseKey } from "./commands";

const key = (code: string, mods: Partial<KeyboardEventInit> = {}, keyName = code) =>
  new KeyboardEvent("keydown", { code, key: keyName, ...mods });

describe("key matching", () => {
  it("parses chords, including a literal plus or equals key", () => {
    expect(parseKey("Ctrl+Shift+S")).toEqual({ ctrl: true, shift: true, alt: false, key: "s" });
    expect(parseKey("Ctrl+=")).toEqual({ ctrl: true, shift: false, alt: false, key: "=" });
    expect(parseKey("F8")).toEqual({ ctrl: false, shift: false, alt: false, key: "f8" });
  });

  it("matches by physical key regardless of shift", () => {
    expect(matches(key("KeyS", { ctrlKey: true, shiftKey: true }, "S"), "Ctrl+Shift+S")).toBe(true);
    expect(matches(key("KeyS", { ctrlKey: true }, "s"), "Ctrl+Shift+S")).toBe(false);
    expect(matches(key("Enter", { ctrlKey: true }, "Enter"), "Ctrl+Enter")).toBe(true);
    expect(matches(key("Backslash", { ctrlKey: true }, "\\"), "Ctrl+\\")).toBe(true);
  });
});
