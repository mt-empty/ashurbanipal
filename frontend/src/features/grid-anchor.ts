import { focusTable } from "../bootstrap/table-focus.js";
import { getLastPayload } from "../core/state.js";
import type { Row } from "../core/types.js";

// A redraw of the grid (a refresh, an auto-refresh tick, a sort) replaces the
// element an open popover is anchored to, and a popover whose anchor left the
// DOM falls back to the viewport's top-left corner. Each grid popover keeps a
// way to find its anchor again; with none, it closes.

interface Anchored {
  name: string;
  el: HTMLElement;
  find: () => HTMLElement | null;
}

const anchored = new Map<HTMLElement, Anchored>();

/** Anchors `pop` (through its CSS anchor `name`) to `el`, and to `find()`'s answer after a redraw. */
export function anchorPopover(pop: HTMLElement, name: string, el: HTMLElement, find: () => HTMLElement | null): void {
  const prev = anchored.get(pop);
  if (prev) prev.el.style.anchorName = "";
  el.style.anchorName = name;
  anchored.set(pop, { name, el, find });
}

/** The element `pop` is anchored to now, found again if a redraw replaced it. */
export function anchorOf(pop: HTMLElement): HTMLElement | null {
  const a = anchored.get(pop);
  if (!a) return null;
  return a.el.isConnected ? a.el : a.find();
}

/** After the grid redraws: moves each open popover to its new anchor, or closes it. */
export function followGridAnchors(): void {
  for (const [pop, a] of anchored) {
    if (!pop.matches(":popover-open") || a.el.isConnected) continue;
    const next = a.find();
    if (next === null) {
      pop.hidePopover();
      continue;
    }
    next.style.anchorName = a.name;
    a.el = next;
  }
}

// The row on the page whose values all still match `row`. A row that changed or
// left the page has none, since a popover about it would show stale values.
function sameRow(row: Row): Element | null {
  const data = getLastPayload();
  if (!data) return null;
  const index = data.rows.findIndex((r) => data.columns.every((c) => r[c.name] === row[c.name]));
  return index < 0 ? null : (document.getElementById("tbody")?.children[index] ?? null);
}

/** Finds `cell`'s counterpart after a redraw: the same column of the same row. */
export function sameRowCell(row: Row, cell: HTMLElement): () => HTMLElement | null {
  const column = cell.closest("td")?.dataset.col;
  return () =>
    column === undefined
      ? null
      : (sameRow(row)?.querySelector<HTMLElement>(`td[data-col="${CSS.escape(column)}"] .cell-text`) ?? null);
}

/** Finds `row`'s record button after a redraw. */
export function sameRowRecordButton(row: Row): () => HTMLElement | null {
  return () => sameRow(row)?.querySelector<HTMLElement>(".record-btn") ?? null;
}

/**
 * The browser returns focus to a dialog's opener, unless a redraw replaced it
 * while the dialog was open: then focus goes to `find()`'s answer, or the table.
 */
export function returnFocusToGrid(dialog: HTMLDialogElement, find: () => HTMLElement | null): void {
  const refocus = () => {
    const at = document.activeElement;
    // Chromium can fire `close` before it takes focus off the hidden dialog's own button.
    if (at !== document.body && !dialog.contains(at)) return;
    const opener = find();
    if (opener) opener.focus({ preventScroll: true });
    else focusTable({ preventScroll: true });
  };
  dialog.addEventListener("close", refocus, { once: true });
}
