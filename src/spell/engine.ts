import nspell from "nspell";

/** A dictionary in Hunspell format, as installed by e.g. hunspell-en_gb. */
export interface Dictionary {
  aff: string;
  dic: string;
}

/** The spell checker proper. Runs in a worker in the app, directly in tests. */
export interface SpellEngine {
  load(dictionary: Dictionary, personal: string[]): Promise<void>;
  /** The words, of those given, that are not in the dictionary. */
  unknown(words: string[]): Promise<string[]>;
  suggest(word: string): Promise<string[]>;
  add(word: string): Promise<void>;
}

/** nspell in this thread. */
export class LocalEngine implements SpellEngine {
  private spell: ReturnType<typeof nspell> | null = null;

  async load(dictionary: Dictionary, personal: string[]): Promise<void> {
    this.spell = nspell(dictionary);
    for (const word of personal) this.spell.add(word);
  }

  async unknown(words: string[]): Promise<string[]> {
    const spell = this.spell;
    if (!spell) return [];
    return words.filter((w) => !spell.correct(w) && !spell.correct(w.replace(/’/g, "'")));
  }

  async suggest(word: string): Promise<string[]> {
    return this.spell?.suggest(word).slice(0, 8) ?? [];
  }

  async add(word: string): Promise<void> {
    this.spell?.add(word);
  }
}
