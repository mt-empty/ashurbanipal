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

/**
 * Finds `cell`'s counterpart after a redraw: the same column of a row whose
 * values all still match `row`. A row that changed or left the page has none,
 * since a popover about it would show stale values.
 */
export function sameRowCell(row: Row, cell: HTMLElement): () => HTMLElement | null {
  const column = cell.closest("td")?.dataset.col;
  return () => {
    const data = getLastPayload();
    if (column === undefined || !data) return null;
    const index = data.rows.findIndex((r) => data.columns.every((c) => r[c.name] === row[c.name]));
    if (index < 0) return null;
    const td = document.getElementById("tbody")?.children[index]?.querySelector(`td[data-col="${CSS.escape(column)}"]`);
    return td?.querySelector<HTMLElement>(".cell-text") ?? null;
  };
}
