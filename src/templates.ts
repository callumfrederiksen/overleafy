/**
 * Starting points for new projects (Ctrl+N). Each is a set of files; every
 * one compiles as it is with TeX Live and pdfLaTeX, offline. {{title}} is
 * replaced by the project's name.
 */

export interface Template {
  id: string;
  title: string;
  description: string;
  files: Record<string, string>;
}

const ARTICLE = String.raw`\documentclass[11pt,a4paper]{article}
\usepackage[utf8]{inputenc}
\usepackage[T1]{fontenc}
\usepackage[british]{babel}
\usepackage{amsmath, amssymb}
\usepackage{graphicx}
\usepackage[hidelinks]{hyperref}

\title{{{title}}}
\author{}
\date{\today}

\begin{document}
\maketitle

\section{Introduction}
Start writing here. The PDF on the right updates as you type.

\begin{equation}
  E = mc^2
  \label{eq:emc}
\end{equation}

Equation~\eqref{eq:emc} is referenced automatically.

\end{document}
`;

const THESIS_MAIN = String.raw`\documentclass[12pt,a4paper,oneside]{report}
\usepackage[utf8]{inputenc}
\usepackage[T1]{fontenc}
\usepackage[british]{babel}
\usepackage{lmodern}
\usepackage[a4paper,margin=2.5cm]{geometry}
\usepackage{setspace}
\usepackage{amsmath, amssymb, amsthm}
\usepackage{graphicx}
\usepackage{booktabs}
\usepackage{csquotes}
\usepackage[backend=biber,style=authoryear]{biblatex}
\addbibresource{refs.bib}
\usepackage[hidelinks]{hyperref}
\usepackage{cleveref}

\newtheorem{theorem}{Theorem}[chapter]

\title{{{title}}}
\author{Your Name}
\date{\today}

\onehalfspacing

% Compile one chapter at a time while writing a long thesis:
% \includeonly{chapters/introduction}

\begin{document}
\maketitle

\begin{abstract}
One paragraph summarising the question, the method and what you found.
\end{abstract}

\tableofcontents

\include{chapters/introduction}
\include{chapters/conclusion}

\printbibliography[heading=bibintoc]

\end{document}
`;

const THESIS_INTRO = String.raw`\chapter{Introduction}
\label{ch:intro}

Each chapter lives in its own file under chapters/. To add one, create
the file and list it in main.tex next to the others.

Cite with \textcite{knuth1984} or \parencite{lamport1994}; the
bibliography is in refs.bib.
`;

const THESIS_CONCLUSION = String.raw`\chapter{Conclusion}
\label{ch:conclusion}

As shown in \cref{ch:intro}, \ldots
`;

const REFS = String.raw`@book{knuth1984,
  author    = {Donald E. Knuth},
  title     = {The {\TeX}book},
  publisher = {Addison-Wesley},
  year      = {1984},
}

@book{lamport1994,
  author    = {Leslie Lamport},
  title     = {{\LaTeX}: A Document Preparation System},
  edition   = {2},
  publisher = {Addison-Wesley},
  year      = {1994},
}
`;

const PAPER = String.raw`\documentclass[11pt,a4paper]{article}
\usepackage[utf8]{inputenc}
\usepackage[T1]{fontenc}
\usepackage[british]{babel}
\usepackage{amsmath, amssymb}
\usepackage{graphicx}
\usepackage{booktabs}
\usepackage{csquotes}
\usepackage[backend=biber,style=numeric-comp]{biblatex}
\addbibresource{refs.bib}
\usepackage[hidelinks]{hyperref}

\title{{{title}}}
\author{First Author \and Second Author}
\date{}

\begin{document}
\maketitle

\begin{abstract}
What the paper does, how, and what it finds, in one paragraph.
\end{abstract}

\section{Introduction}
Related work~\cite{knuth1984,lamport1994}.

\section{Method}

\section{Results}

\section{Conclusion}

\printbibliography

\end{document}
`;

const SLIDES = String.raw`\documentclass[aspectratio=169]{beamer}
\usetheme{default}
\setbeamertemplate{navigation symbols}{}
\usepackage[utf8]{inputenc}
\usepackage[T1]{fontenc}
\usepackage[british]{babel}
\usepackage{amsmath}

\title{{{title}}}
\author{Your Name}
\date{\today}

\begin{document}

\begin{frame}
  \titlepage
\end{frame}

\begin{frame}{Outline}
  \tableofcontents
\end{frame}

\section{Motivation}
\begin{frame}{Why this matters}
  \begin{itemize}
    \item<1-> A first point
    \item<2-> Revealed on the next click
  \end{itemize}
\end{frame}

\section{Main result}
\begin{frame}{The result}
  \begin{columns}
    \begin{column}{0.5\textwidth}
      \[ \int_0^1 x^2 \, dx = \frac{1}{3} \]
    \end{column}
    \begin{column}{0.5\textwidth}
      Explanation beside the maths.
    \end{column}
  \end{columns}
\end{frame}

\end{document}
`;

const LAB = String.raw`\documentclass[11pt,a4paper]{article}
\usepackage[utf8]{inputenc}
\usepackage[T1]{fontenc}
\usepackage[british]{babel}
\usepackage[a4paper,margin=2.5cm]{geometry}
\usepackage{amsmath}
\usepackage{siunitx}
\usepackage{booktabs}
\usepackage{graphicx}
\usepackage[hidelinks]{hyperref}

\title{{{title}}}
\author{Your Name \\ \small Lab partner: }
\date{\today}

\begin{document}
\maketitle

\begin{abstract}
Aim, method and main result with its uncertainty, e.g.\ $g = \qty{9.79 \pm 0.04}{\metre\per\second\squared}$.
\end{abstract}

\section{Aim}

\section{Method}

\section{Results}
\begin{table}[htbp]
  \centering
  \caption{Measured periods.}
  \label{tab:periods}
  \begin{tabular}{S[table-format=1.2] S[table-format=1.3]}
    \toprule
    {Length (\si{\metre})} & {Period (\si{\second})} \\
    \midrule
    0.50 & 1.419 \\
    1.00 & 2.006 \\
    \bottomrule
  \end{tabular}
\end{table}

\section{Discussion}
Table~\ref{tab:periods} shows \ldots

\section{Conclusion}

\end{document}
`;

const PROBLEMS = String.raw`\documentclass[11pt,a4paper]{article}
\usepackage[utf8]{inputenc}
\usepackage[T1]{fontenc}
\usepackage[british]{babel}
\usepackage[a4paper,margin=2.5cm]{geometry}
\usepackage{amsmath, amssymb, amsthm}
\usepackage{enumitem}

% Set to true to print the solutions.
\newif\ifsolutions
\solutionsfalse

\newcounter{problem}
\newenvironment{problem}{\refstepcounter{problem}\par\medskip\noindent\textbf{Problem \theproblem.}\ }{\par}
\newenvironment{solution}{\par\noindent\textit{Solution.}\ }{\hfill$\square$\par}

\title{{{title}}}
\author{}
\date{}

\begin{document}
\maketitle

\begin{problem}
Show that $\sum_{k=1}^{n} k = \frac{n(n+1)}{2}$.
\end{problem}
\ifsolutions
\begin{solution}
By induction on $n$.
\end{solution}
\fi

\begin{problem}
\begin{enumerate}[label=(\alph*)]
  \item First part.
  \item Second part.
\end{enumerate}
\end{problem}

\end{document}
`;

const LETTER = String.raw`\documentclass[11pt,a4paper]{letter}
\usepackage[utf8]{inputenc}
\usepackage[T1]{fontenc}
\usepackage[british]{babel}
\usepackage[a4paper,margin=2.5cm]{geometry}

\signature{Your Name}
\address{Your Address \\ Town \\ Postcode}

\begin{document}
\begin{letter}{Recipient \\ Their Address \\ Town \\ Postcode}
\opening{Dear Sir or Madam,}

The body of the letter.

\closing{Yours faithfully,}
\end{letter}
\end{document}
`;

export const TEMPLATES: Template[] = [
  { id: "article", title: "Article", description: "A short document with sections and equations", files: { "main.tex": ARTICLE } },
  {
    id: "thesis",
    title: "Thesis or dissertation",
    description: "Chapters in separate files, contents, bibliography",
    files: {
      "main.tex": THESIS_MAIN,
      "chapters/introduction.tex": THESIS_INTRO,
      "chapters/conclusion.tex": THESIS_CONCLUSION,
      "refs.bib": REFS,
    },
  },
  { id: "paper", title: "Research paper", description: "Abstract, sections and a numbered bibliography", files: { "main.tex": PAPER, "refs.bib": REFS } },
  { id: "slides", title: "Slides (Beamer)", description: "16:9 talk with sections, columns and reveals", files: { "main.tex": SLIDES } },
  { id: "lab", title: "Lab report", description: "Units with siunitx, a results table", files: { "main.tex": LAB } },
  { id: "problems", title: "Problem sheet", description: "Numbered problems, solutions you can switch on", files: { "main.tex": PROBLEMS } },
  { id: "letter", title: "Letter", description: "A formal letter", files: { "main.tex": LETTER } },
];

/** The files of a template for a project called `title`. */
export function templateFiles(template: Template, title: string): Record<string, string> {
  // Project names are letters, numbers, spaces, dots and dashes: safe in TeX.
  const safe = title.replace(/[^\p{L}\p{N} .-]/gu, "");
  return Object.fromEntries(Object.entries(template.files).map(([path, text]) => [path, text.replace(/\{\{title\}\}/g, safe)]));
}
