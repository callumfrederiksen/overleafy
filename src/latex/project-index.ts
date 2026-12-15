import type { ProjectIndex } from "../editor/latex";

/**
 * Labels, citation keys and user-defined commands and environments across
 * the project, kept current from file contents. Feeds autocomplete and the
 * "did you mean" hints.
 */
export class ProjectIndexStore implements ProjectIndex {
  private texts = new Map<string, string>();
  private fileList: string[] = [];
  private cache: { labels: string[]; keys: string[]; commands: string[]; envs: string[] } | null = null;

  setFiles(files: string[]): void {
    this.fileList = files;
    for (const path of [...this.texts.keys()]) if (!files.includes(path)) this.texts.delete(path);
    this.cache = null;
  }

  /** The last known text of a file, if it is indexed. */
  text(path: string): string | undefined {
    return this.texts.get(path);
  }

  update(path: string, text: string): void {
    if (this.texts.get(path) === text) return;
    this.texts.set(path, text);
    this.cache = null;
  }

  private compute() {
    if (this.cache) return this.cache;
    const labels = new Set<string>();
    const keys = new Set<string>();
    const commands = new Set<string>();
    const envs = new Set<string>();
    for (const [path, text] of this.texts) {
      if (path.endsWith(".bib")) {
        for (const m of text.matchAll(/@(\w+)\s*[{(]\s*([^,\s]+)\s*,/g)) {
          if (!/^(string|comment|preamble)$/i.test(m[1])) keys.add(m[2]);
        }
        continue;
      }
      const source = stripComments(text);
      for (const m of source.matchAll(/\\label\{([^}]+)\}/g)) labels.add(m[1]);
      for (const m of source.matchAll(/\\bibitem(?:\[[^\]]*\])?\{([^}]+)\}/g)) keys.add(m[1]);
      for (const m of source.matchAll(/\\(?:re)?newcommand\*?\s*\{?\\([A-Za-z@]+)\}?/g)) commands.add(m[1]);
      for (const m of source.matchAll(/\\(?:providecommand|DeclareMathOperator|DeclareRobustCommand)\*?\s*\{?\\([A-Za-z@]+)\}?/g)) {
        commands.add(m[1]);
      }
      for (const m of source.matchAll(/\\(?:g|e|x)?def\s*\\([A-Za-z@]+)/g)) commands.add(m[1]);
      for (const m of source.matchAll(/\\(?:re)?newenvironment\*?\s*\{([^}]+)\}/g)) envs.add(m[1]);
      for (const m of source.matchAll(/\\(?:newtheorem|declaretheorem)\*?\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g)) envs.add(m[1]);
    }
    const sorted = (s: Set<string>) => [...s].sort((a, b) => a.localeCompare(b));
    this.cache = { labels: sorted(labels), keys: sorted(keys), commands: sorted(commands), envs: sorted(envs) };
    return this.cache;
  }

  labels(): string[] {
    return this.compute().labels;
  }
  citeKeys(): string[] {
    return this.compute().keys;
  }
  commands(): string[] {
    return this.compute().commands;
  }
  environments(): string[] {
    return this.compute().envs;
  }
  files(): string[] {
    return this.fileList;
  }
}

/** Removes % comments, keeping escaped \% signs. */
export function stripComments(text: string): string {
  return text.replace(/(^|[^\\])%.*$/gm, "$1");
}
