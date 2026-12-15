// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { Palette } from "./palette";

function key(input: HTMLInputElement, k: string) {
  input.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
}

describe("palette navigation", () => {
  afterEach(() => document.body.replaceChildren());

  it("keeps keys typed while the next palette loads", async () => {
    const palette = new Palette(() => document.body);
    let release!: () => void;
    const loaded = new Promise<void>((r) => (release = r));
    palette.open({
      placeholder: "Places",
      items: [
        {
          label: "USB",
          navigates: true,
          run: async () => {
            await loaded;
            palette.open({ placeholder: "Folder", items: [{ label: "notes.pdf", run: () => undefined }] });
          },
        },
      ],
    });
    const first = document.querySelector<HTMLInputElement>(".palette input")!;
    key(first, "Enter");
    // Still up (and focused) while loading, so typing goes here.
    expect(palette.isOpen).toBe(true);
    first.value = "not";
    release();
    await loaded;
    await new Promise((r) => setTimeout(r, 0));
    const next = document.querySelector<HTMLInputElement>(".palette input")!;
    expect(next.placeholder).toBe("Folder");
    expect(next.value).toBe("not");
    expect(document.querySelectorAll(".palette").length).toBe(1);
  });

  it("closes if the next palette never opens", async () => {
    const palette = new Palette(() => document.body);
    let closed = false;
    palette.open({ placeholder: "Places", items: [{ label: "x", navigates: true, run: async () => undefined }] }, () => (closed = true));
    key(document.querySelector<HTMLInputElement>(".palette input")!, "Enter");
    await new Promise((r) => setTimeout(r, 0));
    expect(palette.isOpen).toBe(false);
    expect(closed).toBe(true);
  });
});

describe("palette navigation, fast keys", () => {
  afterEach(() => document.body.replaceChildren());

  it("replays Backspaces pressed while loading, one level each", async () => {
    const palette = new Palette(() => document.body);
    const seen: string[] = [];
    const level = (name: string, parent: string | null): void =>
      palette.open({
        placeholder: name,
        items: [{ label: "x", run: () => undefined }],
        onBack: parent ? async () => { await new Promise((r) => setTimeout(r, 5)); seen.push(parent); level(parent, parent === "home" ? "places" : null); } : undefined,
      });
    level("Documents", "home");
    const input = document.querySelector<HTMLInputElement>(".palette input")!;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace" }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace" }));
    await new Promise((r) => setTimeout(r, 40));
    expect(seen).toEqual(["home", "places"]);
    expect(document.querySelector<HTMLInputElement>(".palette input")!.placeholder).toBe("places");
  });
});
