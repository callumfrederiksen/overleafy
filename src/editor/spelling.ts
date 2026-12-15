import { type Extension, RangeSetBuilder, StateEffect } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { SpellChecker } from "../spell/checker";
import { checkableWords, type Word } from "../spell/words";

const misspelt = Decoration.mark({ class: "cm-misspelt" });
/** Redraws after the checker has answered. */
const refresh = StateEffect.define<null>();
/** Words are checked this long after typing stops. */
const DELAY_MS = 250;

/**
 * Underlines misspelt prose. Words come from checkableWords (no commands,
 * maths or keys); the checker caches answers, so redrawing is cheap and
 * only new words go to the dictionary worker. The word being typed is not
 * underlined until the cursor leaves it.
 */
export function spelling(checker: SpellChecker): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet = Decoration.none;
      private words: Word[] = [];
      private timer = 0;
      private typing = false;
      private stop: () => void;

      constructor(private view: EditorView) {
        this.stop = checker.onChange(() => {
          // Answers arrive asynchronously; redraw from the cache.
          queueMicrotask(() => this.view.dispatch({ effects: refresh.of(null) }));
        });
        this.scan();
      }

      update(update: ViewUpdate) {
        if (update.docChanged) {
          this.typing = true;
          // Shift what is known so underlines stay on their words while typing.
          this.words = this.words
            .map((w) => ({ ...w, from: update.changes.mapPos(w.from, 1), to: update.changes.mapPos(w.to, -1) }))
            .filter((w) => w.to > w.from);
          window.clearTimeout(this.timer);
          this.timer = window.setTimeout(() => {
            this.typing = false;
            this.scan();
            this.view.dispatch({ effects: refresh.of(null) });
          }, DELAY_MS);
        }
        if (update.docChanged || update.viewportChanged || update.selectionSet || update.transactions.some((t) => t.effects.some((e) => e.is(refresh)))) {
          this.decorations = this.build(update.view);
        }
      }

      private scan() {
        this.words = checkableWords(this.view.state.doc.toString());
        checker.request(this.words.map((w) => w.word));
        this.decorations = this.build(this.view);
      }

      private build(view: EditorView): DecorationSet {
        const builder = new RangeSetBuilder<Decoration>();
        const head = view.state.selection.main.head;
        let last = -1;
        for (const { from, to } of view.visibleRanges) {
          for (const w of this.words) {
            if (w.to < from || w.from > to || w.from < last) continue;
            // The word under the cursor is still being written.
            if (this.typing && head >= w.from && head <= w.to) continue;
            const word = view.state.doc.sliceString(w.from, w.to);
            if (word !== w.word) continue; // edited since the last scan
            if (checker.isKnown(word) === false) {
              builder.add(w.from, w.to, misspelt);
              last = w.to;
            }
          }
        }
        return builder.finish();
      }

      destroy() {
        window.clearTimeout(this.timer);
        this.stop();
      }
    },
    { decorations: (v) => v.decorations },
  );
  return [plugin, EditorView.baseTheme({ ".cm-misspelt": { textDecoration: "underline dotted var(--accent)", textDecorationThickness: "1.5px", textUnderlineOffset: "3px" } })];
}

/** The misspelt words of a text, after asking the checker about all of them. */
export async function misspellings(text: string, checker: SpellChecker): Promise<Word[]> {
  const words = checkableWords(text);
  await checker.check(words.map((w) => w.word));
  return words.filter((w) => checker.isKnown(w.word) === false);
}
