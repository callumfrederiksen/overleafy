import type { Dictionary, SpellEngine } from "./engine";

/** The engine in a Web Worker. */
export class WorkerEngine implements SpellEngine {
  private worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  private pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  private seq = 0;

  constructor() {
    this.worker.onmessage = (event: MessageEvent) => {
      const { id, result, error } = event.data as { id: number; result?: unknown; error?: string };
      const waiting = this.pending.get(id);
      this.pending.delete(id);
      if (error) waiting?.reject(new Error(error));
      else waiting?.resolve(result);
    };
  }

  private call<T>(method: string, ...args: unknown[]): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.worker.postMessage({ id, method, args });
    });
  }

  load(dictionary: Dictionary, personal: string[]) {
    return this.call<void>("load", dictionary, personal);
  }
  unknown(words: string[]) {
    return this.call<string[]>("unknown", words);
  }
  suggest(word: string) {
    return this.call<string[]>("suggest", word);
  }
  add(word: string) {
    return this.call<void>("add", word);
  }
}

/**
 * Remembers which words are known, so the editor can underline from a cache
 * on every keystroke and only ask the engine about new words.
 */
export class SpellChecker {
  private known = new Map<string, boolean>();
  private listeners = new Set<() => void>();
  private asking: Promise<void> | null = null;
  private queue = new Set<string>();

  constructor(private engine: SpellEngine) {}

  /** True or false when the word has been checked; undefined when not yet. */
  isKnown(word: string): boolean | undefined {
    return this.known.get(word);
  }

  /** Checks words not seen before; listeners hear when results arrive. */
  request(words: Iterable<string>): void {
    for (const w of words) if (!this.known.has(w)) this.queue.add(w);
    if (this.queue.size && !this.asking) this.asking = this.flush();
  }

  /** Checks words and waits for the results. */
  async check(words: string[]): Promise<void> {
    this.request(words);
    while (this.asking) await this.asking;
  }

  private async flush(): Promise<void> {
    while (this.queue.size) {
      const batch = [...this.queue];
      this.queue.clear();
      const unknown = new Set(await this.engine.unknown(batch).catch(() => [] as string[]));
      for (const w of batch) this.known.set(w, !unknown.has(w));
    }
    this.asking = null;
    for (const listener of this.listeners) listener();
  }

  suggest(word: string): Promise<string[]> {
    return this.engine.suggest(word);
  }

  async add(word: string): Promise<void> {
    await this.engine.add(word);
    this.known.set(word, true);
    for (const listener of this.listeners) listener();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
