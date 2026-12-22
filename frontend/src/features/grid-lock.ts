import { tableEl } from "../bootstrap/table-focus.js";
import { $ } from "../core/dom.js";
import { scopeSettled, viewIdentity } from "../core/state.js";
import { syncCopyButtons } from "./copy-menu.js";

// The scope and view the grid was drawn for; null before the first render.
let gridKey: string | null = null;

export function markGridDrawn(): void {
  gridKey = viewIdentity();
}

// The grid shows another view than the one in the state, after a switch that could not wait.
export function gridIsStale(): boolean {
  return gridKey !== null && gridKey !== viewIdentity();
}

// A switch that could not wait for its rows (a schema, source or history
// change, ui-guidelines R14) leaves the old grid dimmed and inert until the
// new one renders, so none of its controls act on the view that replaced it.
export function syncGridLock(): void {
  if (gridKey === null) return;
  const locked = gridIsStale();
  tableEl.inert = locked;
  tableEl.toggleAttribute("data-stale", locked);
  // The note buttons sit outside the table but act on the grid's columns and sort.
  // The table list, the diagram and the join builder name tables in the scope, so they wait for its lists.
  const settling = !scopeSettled();
  $("tables").inert = settling;
  $<HTMLButtonElement>("diagram-btn").disabled = settling;
  $<HTMLButtonElement>("join-btn").disabled = settling;
  $<HTMLButtonElement>("join-edit-btn").disabled = settling;
  for (const id of ["columns-btn", "structure-btn", "sort-note-show", "sort-note-clear", "all-hidden-show"]) {
    $<HTMLButtonElement>(id).disabled = locked;
  }
  syncCopyButtons(locked);
  if (!locked) return;
  // updatePager sets them again once the new grid renders.
  $<HTMLButtonElement>("prev").disabled = true;
  $<HTMLButtonElement>("next").disabled = true;
  for (const id of ["columns-pop", "cell-pop", "refby-pop", "cv-pop", "copy-pop"]) $(id).hidePopover();
}
