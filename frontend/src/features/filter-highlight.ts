import { $ } from "../core/dom.js";
import { joinAliases } from "../core/state.js";
import { type FilterColumns, filterDslErrorAt } from "../lib/filter-dsl.js";
import { endsInUnfinishedWord, nameOf, type Token, tokenizeFilterDsl } from "../lib/filter-tokens.js";
import { columnNamed, filterColumnsInView } from "./join-view.js";
import { attachOverlayHighlight, tokenSpans } from "./overlay-highlight.js";

// A coloured copy of #filter's text drawn behind the transparent-text input, so
// the native caret, selection and IME keep working. The copy is dropped (`.plain`)
// when the text overflows the field, because WebKit does not report its scroll.
const input = $<HTMLInputElement>("filter");
const wrap = $("filter-wrap");
const textEl = $("filter-hl-text");

// One span per token of a huge paste would blow the stack, so longer text stays plain.
const MAX_HIGHLIGHT_CHARS = 1024;

// A last column token still being typed: its name so far begins a known column's.
function startsAColumn(t: Token, text: string, columns: FilterColumns | undefined): boolean {
  if (t.kind !== "column" || !columns) return false;
  const typed = nameOf(text.slice(t.start, t.end)).split(".").at(-1)?.toLowerCase() ?? "";
  return columns.names.some((names) => names.some((n) => n.toLowerCase().startsWith(typed)));
}

function render(): void {
  const text = input.value;
  if (text.length > MAX_HIGHLIGHT_CHARS) {
    textEl.replaceChildren();
    wrap.classList.add("plain");
    return;
  }
  const { tokens } = tokenizeFilterDsl(text);
  // Submit trims before parsing, so the error is found in the trimmed text.
  const lead = text.length - text.trimStart().length;
  const trimmed = text.trim();
  const columns = filterColumnsInView();
  const error = filterDslErrorAt(trimmed, joinAliases(), columns);
  // An error at the very end is just unfinished typing, and an open quote is
  // only unfinished until it closes.
  let at = error && error.index < trimmed.length && !error.message.startsWith("unterminated") ? error.index + lead : -1;
  const bad = tokens.find((t) => t.start <= at && at < t.end);
  if (bad && bad.end >= lead + trimmed.length && (endsInUnfinishedWord(text) || startsAColumn(bad, text, columns)))
    at = -1;
  // Only a json column takes a path, which the parser can't know (features/json-path.ts says why on submit).
  const notJson = (t: Token): boolean =>
    (t.kind === "arrow" || t.kind === "key") && (columnNamed(t.column)?.class ?? "json") !== "json";
  textEl.replaceChildren(...tokenSpans(text, tokens, (t) => (t.start <= at && at < t.end) || notJson(t)));
  wrap.classList.toggle("plain", input.scrollWidth > input.clientWidth);
}

attachOverlayHighlight(input, render);
