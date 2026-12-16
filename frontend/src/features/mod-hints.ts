// ---- the ⌘ / Ctrl button in the top bar: while it is hovered or keyboard-focused,
// its note is open, and CSS outlines every cell where a Ctrl/⌘-click
// does more (td.expandable) for as long as the note is open. ----

import { $, el } from "../core/dom.js";
import { isMac, modKeyLabel } from "../core/platform.js";
import { markOverflowCells } from "./grid.js";

const wrap = $("mod-hints");
const btn = $<HTMLButtonElement>("mod-hints-btn");
const note = $("mod-hints-note");
btn.textContent = modKeyLabel;
btn.classList.toggle("mod-word", !isMac);
btn.setAttribute("aria-label", `show where ${modKeyLabel}-click does more`);
note.append(
  `${modKeyLabel}-click a `,
  el("span", "mod-hints-swatch"),
  " cell to open its value in a window.",
  el("br"),
  `Hold Shift (&), ${modKeyLabel} (|) or both (≠) over = or a listed value to add it to the filter with AND, OR or AND !=.`,
);

let hovered = false;
let focused = false;

function sync(): void {
  const show = hovered || focused;
  if (show === note.matches(":popover-open")) return;
  // Widths may have changed since render; the outlines must match what Ctrl/⌘-click opens.
  if (show) markOverflowCells();
  note.togglePopover(show);
}

// The note is a DOM child of the wrapper, so moving onto it is not a leave.
wrap.addEventListener("pointerenter", () => {
  hovered = true;
  sync();
});
wrap.addEventListener("pointerleave", () => {
  hovered = false;
  sync();
});
btn.addEventListener("focus", () => {
  focused = btn.matches(":focus-visible");
  sync();
});
btn.addEventListener("blur", () => {
  focused = false;
  sync();
});
