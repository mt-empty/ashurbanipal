// ---- held keys on click-to-filter buttons: Shift adds with AND, ⌘/Ctrl with OR,
// both exclude (AND !=). While one is held, :root[data-compose] swaps the `=`
// icons for &, | or ≠ (styles.css). ----

import { $ } from "../core/dom.js";
import { hasModKey } from "../core/platform.js";
import { joinAliases } from "../core/state.js";
import { type ClickClauses, type ComposeMode, composeFilter } from "../lib/filter-dsl.js";

const root = document.documentElement;
const box = $<HTMLInputElement>("filter");
let mode: ComposeMode | null = null;

export function composeModeOf(e: MouseEvent | KeyboardEvent): ComposeMode | null {
  const mod = hasModKey(e);
  if (mod) return e.shiftKey ? "not" : "or";
  return e.shiftKey ? "and" : null;
}

// What a click in `mode` writes: the clause alone with no mode, else added to the box's text.
export function composedText(clauses: ClickClauses, clickMode: ComposeMode | null): string {
  return clickMode === null ? clauses.eq : composeFilter(box.value, clauses, clickMode, joinAliases());
}

// With an empty box, AND and OR write what a plain click does, so only ≠ shows.
function setMode(next: ComposeMode | null): void {
  const shown = next === "not" || (next !== null && box.value.trim() !== "") ? next : null;
  if (shown === mode) return;
  mode = shown;
  if (mode === null) delete root.dataset.compose;
  else root.dataset.compose = mode;
}

const isModifierKey = (key: string) => key === "Shift" || key === "Control" || key === "Meta";
// Typing capitals in a text field must not light the grid up; moving the pointer with the key held does.
const typing = () =>
  document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement;

window.addEventListener(
  "keydown",
  (e) => {
    if (!isModifierKey(e.key)) setMode(null);
    else if (!typing()) setMode(composeModeOf(e));
  },
  true,
);
window.addEventListener("keyup", (e) => isModifierKey(e.key) && setMode(mode === null ? null : composeModeOf(e)), true);
// Keys pressed while the window had no focus only show up on the next pointer event.
window.addEventListener("pointermove", (e) => setMode(composeModeOf(e)), { passive: true });
window.addEventListener("blur", () => setMode(null));
document.addEventListener("visibilitychange", () => setMode(null));
