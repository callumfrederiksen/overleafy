/**
 * Turning a DOI, arXiv id or ISBN into a BibTeX entry. Only the lookup needs
 * the network (the backend fetches); everything here is offline and pure.
 */

export type Identifier = { kind: "doi"; id: string } | { kind: "arxiv"; id: string } | { kind: "isbn"; id: string };

/** Recognises what was pasted: a bare id, a prefixed one, or a URL. */
export function parseIdentifier(raw: string): Identifier | null {
  const text = raw.trim().replace(/^<|>$/g, "");
  if (!text) return null;

  const arxiv =
    /^(?:arxiv:\s*|https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/)?((?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}))(?:v\d+)?(?:\.pdf)?$/i.exec(
      text,
    );
  if (arxiv) return { kind: "arxiv", id: arxiv[1] };

  const doi = /^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)?(10\.\d{4,9}\/\S+)$/i.exec(text);
  if (doi) {
    const id = decodeURIComponent(doi[1]).replace(/[.,;]$/, "");
    // arXiv's own DOIs: look them up as arXiv entries.
    const viaArxiv = /^10\.48550\/arxiv\.(.+)$/i.exec(id);
    return viaArxiv ? { kind: "arxiv", id: viaArxiv[1] } : { kind: "doi", id };
  }

  const isbn = text.replace(/^isbn(?:-1[03])?:?\s*/i, "").replace(/[\s-]/g, "");
  if (/^\d{9}[\dX]$/i.test(isbn) || /^\d{13}$/.test(isbn)) {
    return validIsbn(isbn) ? { kind: "isbn", id: isbn.toUpperCase() } : null;
  }
  return null;
}

export function validIsbn(isbn: string): boolean {
  if (isbn.length === 10) {
    let sum = 0;
    for (let i = 0; i < 10; i++) sum += (10 - i) * (isbn[i].toUpperCase() === "X" ? 10 : Number(isbn[i]));
    return sum % 11 === 0;
  }
  let sum = 0;
  for (let i = 0; i < 13; i++) sum += (i % 2 ? 3 : 1) * Number(isbn[i]);
  return sum % 10 === 0;
}

export interface BibEntry {
  type: string;
  key: string;
  fields: [string, string][];
}

/** Reads the first entry of a BibTeX text (as doi.org returns it). */
export function parseBibtex(text: string): BibEntry | null {
  const head = /@(\w+)\s*\{\s*([^,\s]*)\s*,/.exec(text);
  if (!head) return null;
  const fields: [string, string][] = [];
  let i = head.index + head[0].length;
  while (i < text.length) {
    const name = /\s*([\w-]+)\s*=\s*/y;
    name.lastIndex = i;
    const m = name.exec(text);
    if (!m) break;
    i = name.lastIndex;
    let value = "";
    if (text[i] === "{") {
      let depth = 0;
      const start = i;
      for (; i < text.length; i++) {
        if (text[i] === "{") depth++;
        else if (text[i] === "}" && --depth === 0) break;
      }
      value = text.slice(start + 1, i);
      i++;
    } else if (text[i] === '"') {
      const end = text.indexOf('"', i + 1);
      value = text.slice(i + 1, end);
      i = end + 1;
    } else {
      const bare = /[^,}\s]+/y;
      bare.lastIndex = i;
      value = bare.exec(text)?.[0] ?? "";
      i = bare.lastIndex;
    }
    fields.push([m[1].toLowerCase(), value.replace(/\s+/g, " ").trim()]);
    const sep = /\s*,?/y;
    sep.lastIndex = i;
    sep.exec(text);
    i = sep.lastIndex;
  }
  return { type: head[1].toLowerCase(), key: head[2], fields };
}

export function field(entry: BibEntry, name: string): string | undefined {
  return entry.fields.find(([k]) => k === name)?.[1];
}

/** The book in an Open Library "jscmd=data" answer, as a BibTeX entry. */
export function isbnEntry(json: string, isbn: string): BibEntry | null {
  let data: Record<string, OpenLibraryBook>;
  try {
    data = JSON.parse(json);
  } catch {
    return null;
  }
  const book = data[`ISBN:${isbn}`] ?? Object.values(data)[0];
  if (!book?.title) return null;
  const fields: [string, string][] = [];
  const authors = (book.authors ?? []).map((a) => a.name).filter(Boolean);
  if (authors.length) fields.push(["author", authors.join(" and ")]);
  fields.push(["title", book.subtitle ? `${book.title}: ${book.subtitle}` : book.title]);
  const publisher = book.publishers?.[0]?.name;
  if (publisher) fields.push(["publisher", publisher]);
  const year = /\d{4}/.exec(book.publish_date ?? "")?.[0];
  if (year) fields.push(["year", year]);
  fields.push(["isbn", isbn]);
  return { type: "book", key: "", fields };
}

interface OpenLibraryBook {
  title?: string;
  subtitle?: string;
  authors?: { name: string }[];
  publishers?: { name: string }[];
  publish_date?: string;
}

const STOP_WORDS = new Set(["a", "an", "the", "on", "of", "in", "for", "to", "and", "with", "towards", "toward", "is", "are", "from", "at", "by"]);

/** Plain text of a BibTeX value: no braces or simple accents commands. */
function plain(value: string): string {
  return value
    .replace(/\\[`'^"~=.uvHcdbtr]\s*\{?([A-Za-z])\}?/g, "$1")
    .replace(/\\[a-zA-Z]+\s*/g, "")
    .replace(/[{}]/g, "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
}

/** A key like knuth1984texbook, made unique against `taken`. */
export function makeKey(entry: BibEntry, taken: Iterable<string>): string {
  const firstAuthor = (field(entry, "author") ?? field(entry, "editor") ?? "").split(/\s+and\s+/i)[0] ?? "";
  const surname = firstAuthor.includes(",") ? firstAuthor.split(",")[0] : firstAuthor.trim().split(/\s+/).pop() ?? "";
  const year = /\d{4}/.exec(field(entry, "year") ?? field(entry, "date") ?? "")?.[0] ?? "";
  const word =
    plain(field(entry, "title") ?? "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .find((w) => w.length > 1 && !STOP_WORDS.has(w)) ?? "";
  const base = (plain(surname).toLowerCase().replace(/[^a-z]/g, "") || "ref") + year + word;
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let c = 98; c <= 122; c++) if (!used.has(base + String.fromCharCode(c))) return base + String.fromCharCode(c);
  let n = 2;
  while (used.has(`${base}${n}`)) n++;
  return `${base}${n}`;
}

const FIELD_ORDER = ["author", "editor", "title", "journal", "booktitle", "publisher", "school", "institution", "year", "month", "volume", "number", "pages", "edition", "isbn", "doi", "eprint", "archiveprefix", "primaryclass", "url"];

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Months as numbers (biber drops "Feb"), page ranges with --. */
function tidyValue(name: string, value: string): string {
  if (name === "month") {
    const i = MONTHS.indexOf(value.slice(0, 3).toLowerCase());
    return i >= 0 ? String(i + 1) : value;
  }
  if (name === "pages") return value.replace(/\s*[–—-]+\s*/g, "--");
  return value;
}

/** One entry, tidily indented, ready to append to a .bib file. */
export function formatEntry(entry: BibEntry): string {
  const rank = (k: string) => {
    const i = FIELD_ORDER.indexOf(k);
    return i < 0 ? FIELD_ORDER.length : i;
  };
  const fields = [...entry.fields]
    .filter(([, v]) => v !== "")
    .map(([k, v]): [string, string] => [k, tidyValue(k, v)])
    .sort((a, b) => rank(a[0]) - rank(b[0]));
  const width = Math.max(0, ...fields.map(([k]) => k.length));
  const lines = fields.map(([k, v]) => `  ${k.padEnd(width)} = {${v}},`);
  return `@${entry.type}{${entry.key},\n${lines.join("\n")}\n}\n`;
}

/** Whether the .bib text already has this DOI, arXiv id or ISBN; returns its key. */
export function existingKey(bib: string, ident: Identifier): string | null {
  const id = ident.id.toLowerCase().replace(/-/g, "");
  const re = /@\w+\s*\{\s*([^,\s]+)\s*,([\s\S]*?)(?=\n@|$)/g;
  for (let m = re.exec(bib); m; m = re.exec(bib)) {
    const body = m[2].toLowerCase().replace(/-/g, "");
    if (body.includes(id)) return m[1];
  }
  return null;
}

/** Fields arXiv entries should have, whatever the DOI service sent. */
export function tidyArxiv(entry: BibEntry, id: string): BibEntry {
  const fields = entry.fields.filter(([k]) => !["copyright", "keywords", "publisher", "url"].includes(k));
  if (!fields.some(([k]) => k === "eprint")) fields.push(["eprint", id]);
  if (!fields.some(([k]) => k === "archiveprefix")) fields.push(["archiveprefix", "arXiv"]);
  return { ...entry, type: "misc", fields };
}

/**
 * Where a new entry goes: the first .bib the document names (\addbibresource
 * or \bibliography), else the project's only .bib, else refs.bib, which the
 * document does not use yet (declared: false).
 */
export function chooseBibFile(texts: string[], files: string[]): { path: string; declared: boolean } {
  for (const text of texts) {
    const source = text.replace(/(^|[^\\])%.*$/gm, "$1");
    const m = /\\addbibresource(?:\[[^\]]*\])?\{([^}]+)\}|\\bibliography\{([^}]+)\}/.exec(source);
    if (m) {
      const name = (m[1] ?? m[2].split(",")[0]).trim();
      return { path: m[1] || name.endsWith(".bib") ? name : `${name}.bib` /* \addbibresource names the file in full */, declared: true };
    }
  }
  const bibs = files.filter((f) => f.toLowerCase().endsWith(".bib"));
  return { path: bibs.length === 1 ? bibs[0] : "refs.bib", declared: false };
}

/** Where to put a key: inside an open \cite{...} at `offset`, else null. */
export function citeInsertion(text: string, offset: number): { at: number; text: (key: string) => string } | null {
  const before = text.slice(Math.max(0, offset - 300), offset);
  const m = /\\[A-Za-z]*cite[A-Za-z]*\*?(?:\[[^\]]*\]){0,2}\{([^}]*)$/.exec(before);
  if (!m) return null;
  const typed = m[1];
  const needsComma = typed.trim() !== "" && !typed.trimEnd().endsWith(",");
  return { at: offset, text: (key) => `${needsComma ? "," : ""}${key}` };
}

/**
 * Sets up a bibliography in the main file when the document has none, so an
 * added reference shows up: biblatex with the .bib and \printbibliography,
 * or \bibliography for a natbib document. Returns null when there is nothing
 * safe to do (a hand-written thebibliography, or no \begin{document}).
 */
export function wireBibliography(main: string, bibPath: string): string | null {
  const source = main.replace(/(^|[^\\])%.*$/gm, "$1");
  if (/\\begin\{thebibliography\}/.test(source)) return null;
  const begin = /^[ \t]*\\begin\{document\}/m.exec(main);
  const end = /^[ \t]*\\end\{document\}/m.exec(main);
  if (!begin || !end) return null;
  let text = main;
  const beforeEnd = (insert: string) => {
    const at = /^[ \t]*\\end\{document\}/m.exec(text)!.index;
    text = `${text.slice(0, at)}${insert}\n\n${text.slice(at)}`;
  };

  const biblatex = /^[ \t]*\\usepackage(?:\[[^\]]*\])?\{biblatex\}.*$/m.exec(text);
  if (biblatex) {
    const at = biblatex.index + biblatex[0].length;
    text = `${text.slice(0, at)}\n\\addbibresource{${bibPath}}${text.slice(at)}`;
    if (!/\\printbibliography/.test(source)) beforeEnd("\\printbibliography");
    return text;
  }
  if (/\\usepackage(?:\[[^\]]*\])?\{natbib\}|\\bibliographystyle\{/.test(source)) {
    const style = /\\bibliographystyle\{/.test(source) ? "" : `\\bibliographystyle{${/natbib/.test(source) ? "plainnat" : "plain"}}\n`;
    beforeEnd(`${style}\\bibliography{${bibPath.replace(/\.bib$/, "")}}`);
    return text;
  }
  const csquotes = /\{babel\}|\{polyglossia\}/.test(source) && !/\{csquotes\}/.test(source) ? "\\usepackage{csquotes}\n" : "";
  const at = begin.index;
  text = `${text.slice(0, at)}${csquotes}\\usepackage[backend=biber]{biblatex}\n\\addbibresource{${bibPath}}\n\n${text.slice(at)}`;
  beforeEnd("\\printbibliography");
  return text;
}
