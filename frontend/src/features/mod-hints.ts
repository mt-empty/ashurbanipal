// ---- the Ctrl/Shift (⌘/⇧) button in the top bar: while it is hovered or
// keyboard-focused, its note lists what each held key does to a click, and
// CSS outlines every cell where a Ctrl/⌘-click does more (td.expandable). ----

import { $, el } from "../core/dom.js";
import { modKeyLabel, shiftKeyLabel } from "../core/platform.js";
import { markOverflowCells } from "./grid.js";

const wrap = $("mod-hints");
const btn = $<HTMLButtonElement>("mod-hints-btn");
const note = $("mod-hints-note");
btn.textContent = `${modKeyLabel}/${shiftKeyLabel}`;
btn.setAttribute("aria-label", `what ${modKeyLabel} and ${shiftKeyLabel} do to a click`);

const keys = (...names: string[]) => {
  const cell = el("span", "mod-hints-keys");
  for (const name of names) cell.append(el("kbd", undefined, name));
  return cell;
};
// The sign the = button shows while the keys are held (compose-keys.ts).
const sign = (glyph: string) => el("span", "mod-hints-sign", glyph);
const row = (keyCell: HTMLElement, target: (Node | string)[], does: string) => {
  const click = el("span", "mod-hints-click");
  click.append("click ", ...target);
  return [keyCell, click, el("span", undefined, does)];
};
const rows = el("span", "mod-hints-rows");
rows.append(
  ...row(keys(modKeyLabel), [el("span", "mod-hints-swatch"), " cell"], "open its value in a window"),
  ...row(keys(shiftKeyLabel), [sign("&")], "add the value with AND"),
  ...row(keys(modKeyLabel), [sign("|")], "add the value with OR"),
  ...row(keys(modKeyLabel, shiftKeyLabel), [sign("≠")], "add the value with AND !="),
);
note.append(
  rows,
  el("span", "mod-hints-foot", "While the keys are held, = shows the sign. Values in a ▾ list work the same way."),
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
// A manual popover has no Escape of its own.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  hovered = false;
  focused = false;
  sync();
});
