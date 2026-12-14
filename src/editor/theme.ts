import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

/**
 * Editor chrome and syntax colours, all read from the theme tokens in
 * styles/theme.css. Switching data-theme on <html> restyles the editor
 * without reconfiguring CodeMirror.
 */
export const editorTheme = EditorView.theme({
  "&": {
    height: "100%",
    color: "var(--text)",
    backgroundColor: "var(--background)",
    fontSize: "var(--size-code)",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: "var(--font-code)",
    lineHeight: "var(--line-code)",
    fontVariantLigatures: "none",
    fontFeatureSettings: '"liga" 0, "calt" 0',
  },
  ".cm-content": { padding: "20px 0", caretColor: "var(--accent)" },
  ".cm-line": { padding: "0 16px 0 0" },
  ".cm-gutters": {
    backgroundColor: "var(--background)",
    color: "var(--gutter)",
    border: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    boxSizing: "border-box",
    minWidth: "var(--gutter-width)",
    padding: "0 20px 0 0",
  },
  ".cm-activeLine": { backgroundColor: "var(--active-line)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--active-line)", color: "var(--accent)" },
  ".cm-cursor, .cm-dropCursor": { borderLeft: "2px solid var(--accent)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection": {
    backgroundColor: "var(--selection) !important",
  },
  ".cm-selectionMatch": { backgroundColor: "var(--active-line)" },
  "&.cm-focused .cm-matchingBracket": {
    backgroundColor: "transparent",
    outline: "1px solid var(--muted)",
    borderRadius: "2px",
  },
  ".cm-env-match": { outline: "1px solid var(--muted)", borderRadius: "2px" },
  ".cm-searchMatch": { backgroundColor: "var(--warning-tint)", outline: "1px solid var(--warning)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "var(--selection)" },

  ".cm-panels": { backgroundColor: "var(--surface)", color: "var(--text)" },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--border)" },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border)" },
  ".cm-panel input, .cm-panel button": { fontFamily: "var(--font-ui)", fontSize: "var(--size-ui)" },
  ".cm-textfield": {
    backgroundColor: "var(--background)",
    color: "var(--text)",
    border: "1px solid var(--border)",
    borderRadius: "var(--radius-small)",
  },
  ".cm-button": {
    backgroundImage: "none",
    backgroundColor: "var(--surface)",
    color: "var(--text)",
    border: "1px solid var(--border)",
    borderRadius: "var(--radius-small)",
  },

  ".cm-tooltip": {
    backgroundColor: "var(--surface)",
    color: "var(--text)",
    border: "1px solid var(--border)",
    borderRadius: "var(--radius)",
    overflow: "hidden",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": {
    fontFamily: "var(--font-code)",
    fontSize: "13px",
    maxHeight: "16em",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { padding: "2px 10px", lineHeight: "20px" },
  ".cm-tooltip-autocomplete ul li[aria-selected]": {
    backgroundColor: "var(--selection)",
    color: "var(--text)",
  },
  ".cm-completionDetail": { color: "var(--muted)", fontStyle: "normal", marginLeft: "12px" },
  ".cm-completionMatchedText": { textDecoration: "none", color: "var(--accent)" },
  ".cm-completionIcon": { display: "none" },

  // Inline diagnostics, as drawn on the UI canvas.
  ".cm-diag-mark-error": {
    textDecoration: "underline wavy var(--error)",
    textUnderlineOffset: "4px",
    textDecorationSkipInk: "none",
  },
  ".cm-diag-mark-warning": {
    textDecoration: "underline wavy var(--warning)",
    textUnderlineOffset: "4px",
    textDecorationSkipInk: "none",
  },
  ".cm-diag-pill": {
    display: "block",
    width: "max-content",
    maxWidth: "calc(100% - 24px)",
    margin: "2px 0 2px 0",
    padding: "4px 12px",
    borderRadius: "var(--radius-small)",
    fontFamily: "var(--font-ui)",
    fontSize: "12.5px",
    lineHeight: "18px",
    whiteSpace: "normal",
  },
  ".cm-diag-pill-error": { color: "var(--error)", backgroundColor: "var(--error-tint)" },
  ".cm-diag-pill-warning": { color: "var(--warning)", backgroundColor: "var(--warning-tint)" },
  ".cm-diag-hint": { opacity: 0.85 },
});

export const latexHighlight = syntaxHighlighting(
  HighlightStyle.define([
    { tag: t.tagName, color: "var(--accent)" },
    { tag: t.atom, color: "var(--success)" },
    { tag: t.keyword, color: "var(--warning)" },
    { tag: t.special(t.variableName), color: "var(--text)" },
    { tag: t.number, color: "var(--warning)" },
    { tag: t.comment, color: "var(--muted)", fontStyle: "normal" },
    { tag: t.bracket, color: "var(--muted)" },
    { tag: t.invalid, color: "var(--text)" },
  ]),
);
