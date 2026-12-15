/**
 * Built-in snippets: type the trigger alone on a line and accept it from the
 * completion list (Enter), then Tab through the fields. Templates use
 * CodeMirror's snippet syntax: ${name} is a field, ${} the final cursor.
 */

export interface Snippet {
  trigger: string;
  title: string;
  template: string;
}

export const SNIPPETS: Snippet[] = [
  {
    trigger: "fig",
    title: "Figure with caption and label",
    template:
      "\\begin{figure}[htbp]\n\t\\centering\n\t\\includegraphics[width=0.8\\linewidth]{${file}}\n\t\\caption{${caption}}\n\t\\label{fig:${label}}\n\\end{figure}\n${}",
  },
  {
    trigger: "subfig",
    title: "Two figures side by side",
    template:
      "\\begin{figure}[htbp]\n\t\\centering\n\t\\begin{subfigure}{0.48\\linewidth}\n\t\t\\includegraphics[width=\\linewidth]{${left}}\n\t\t\\caption{${}}\n\t\\end{subfigure}\\hfill\n\t\\begin{subfigure}{0.48\\linewidth}\n\t\t\\includegraphics[width=\\linewidth]{${right}}\n\t\t\\caption{${}}\n\t\\end{subfigure}\n\t\\caption{${caption}}\n\t\\label{fig:${label}}\n\\end{figure}\n",
  },
  {
    trigger: "tab",
    title: "Table (booktabs) with caption and label",
    template:
      "\\begin{table}[htbp]\n\t\\centering\n\t\\caption{${caption}}\n\t\\label{tab:${label}}\n\t\\begin{tabular}{${lcr}}\n\t\t\\toprule\n\t\t${A} & ${B} & ${C} \\\\\n\t\t\\midrule\n\t\t${} &  &  \\\\\n\t\t\\bottomrule\n\t\\end{tabular}\n\\end{table}\n",
  },
  { trigger: "eq", title: "Numbered equation with label", template: "\\begin{equation}\n\t${}\n\t\\label{eq:${label}}\n\\end{equation}\n" },
  { trigger: "eqn", title: "Unnumbered equation", template: "\\[\n\t${}\n\\]\n" },
  { trigger: "ali", title: "Aligned equations", template: "\\begin{align}\n\t${a} &= ${b} \\\\\n\t${} &= \n\\end{align}\n" },
  { trigger: "item", title: "Bulleted list", template: "\\begin{itemize}\n\t\\item ${}\n\\end{itemize}\n" },
  { trigger: "enum", title: "Numbered list", template: "\\begin{enumerate}\n\t\\item ${}\n\\end{enumerate}\n" },
  { trigger: "desc", title: "Description list", template: "\\begin{description}\n\t\\item[${term}] ${}\n\\end{description}\n" },
  { trigger: "sec", title: "Section with label", template: "\\section{${title}}\n\\label{sec:${label}}\n${}" },
  { trigger: "ssec", title: "Subsection with label", template: "\\subsection{${title}}\n\\label{sec:${label}}\n${}" },
  { trigger: "chap", title: "Chapter with label", template: "\\chapter{${title}}\n\\label{ch:${label}}\n${}" },
  { trigger: "thm", title: "Theorem", template: "\\begin{theorem}\n\t${}\n\\end{theorem}\n" },
  { trigger: "lem", title: "Lemma", template: "\\begin{lemma}\n\t${}\n\\end{lemma}\n" },
  { trigger: "defn", title: "Definition", template: "\\begin{definition}\n\t${}\n\\end{definition}\n" },
  { trigger: "proof", title: "Proof", template: "\\begin{proof}\n\t${}\n\\end{proof}\n" },
  { trigger: "frame", title: "Beamer slide", template: "\\begin{frame}{${title}}\n\t${}\n\\end{frame}\n" },
  {
    trigger: "cols",
    title: "Beamer two columns",
    template: "\\begin{columns}\n\t\\begin{column}{0.5\\textwidth}\n\t\t${left}\n\t\\end{column}\n\t\\begin{column}{0.5\\textwidth}\n\t\t${right}\n\t\\end{column}\n\\end{columns}\n",
  },
  { trigger: "code", title: "Code listing (listings)", template: "\\begin{lstlisting}[language=${Python}]\n${}\n\\end{lstlisting}\n" },
  { trigger: "mat", title: "Matrix in brackets", template: "\\begin{pmatrix}\n\t${a} & ${b} \\\\\n\t${c} & ${d}\n\\end{pmatrix}" },
  { trigger: "cases", title: "Cases", template: "\\begin{cases}\n\t${a} & \\text{if } ${condition} \\\\\n\t${b} & \\text{otherwise}\n\\end{cases}" },
  { trigger: "tikz", title: "TikZ picture", template: "\\begin{tikzpicture}\n\t${}\n\\end{tikzpicture}\n" },
  { trigger: "quote", title: "Quotation", template: "\\begin{quote}\n\t${}\n\\end{quote}\n" },
  { trigger: "mini", title: "Minipage", template: "\\begin{minipage}{${0.48}\\linewidth}\n\t${}\n\\end{minipage}" },
];

/**
 * Snippets offered for the text before the cursor on its line: a trigger
 * word alone on the line (so they never get in the way of prose).
 */
export function snippetsFor(lineBefore: string): { word: string; snippets: Snippet[] } | null {
  const m = /^\s*([a-z]{2,})$/.exec(lineBefore);
  if (!m) return null;
  const word = m[1];
  const snippets = SNIPPETS.filter((s) => s.trigger.startsWith(word));
  return snippets.length ? { word, snippets } : null;
}
