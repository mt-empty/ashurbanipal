// ---- value window: one cell's value in a modal, opened by Ctrl/⌘-click on a
// cell that has a popup, or from a value the record view or the popup cuts
// short. The modal makes the page behind inert, so the browser's own find
// searches only this value. ----

import { $, copyText, el } from "../core/dom.js";
import { modKeyLabel } from "../core/platform.js";
import type { Column, Row, TableRef } from "../core/types.js";
import { type Wrap, whileViewStays } from "./filter-ui.js";
import { returnFocusToGrid } from "./grid-anchor.js";
import { displayName, filterColumn } from "./join-view.js";
import { type JsonCellOptions, jsonCellTree } from "./json-cell-tree.js";

/** Fills whichever of the two elements fits the value, and hides the other: a tree for JSON, else plain text. */
export function fillValue(pre: HTMLElement, tree: HTMLElement, text: string, col: Column, opts: JsonCellOptions): void {
  const drawn = jsonCellTree(col, text, opts);
  pre.hidden = drawn !== null;
  tree.hidden = drawn === null;
  if (drawn) tree.replaceChildren(drawn);
  else pre.textContent = text;
}

const dialog = () => $<HTMLDialogElement>("value-dialog");

/** The window's table and row, when the view is a table with a one-column key; empty for a join. */
export function rowLabel(table: TableRef | null, columns: Column[], row: Row): string {
  if (!table) return "";
  const pk = columns.filter((c) => c.key === "pk");
  return pk.length === 1 ? `${table.table} · row ${row[pk[0].name] ?? ""}` : table.table;
}

interface ValueOrigin {
  where: string;
  // Finds the control that opened the window, again if a redraw replaced it.
  opener: () => HTMLElement | null;
  // The record view under the window: its column's filter name, and what closes it before a filter runs.
  filterName?: string;
  act?: Wrap;
}

/** Opens the whole of one cell's value, over the grid or over the record view. */
export function openValueDialog(
  text: string,
  col: Column,
  { where, opener, filterName = filterColumn(col), act = whileViewStays(() => {}) }: ValueOrigin,
): void {
  $("cell-pop").hidePopover();
  $("value-name").textContent = displayName(col);
  const type = $("value-type");
  type.textContent = col.type;
  type.title = col.type;
  $("value-where").textContent = where;
  $("value-where").hidden = where === "";
  const copy = $("value-copy");
  copy.onclick = () => copyText(text, copy);
  const closeAndRun: Wrap = (run) => () => {
    dialog().close();
    act(run)();
  };
  fillValue($("value-pre"), $("value-json"), text, col, { act: closeAndRun, filterName });
  returnFocusToGrid(dialog(), opener);
  dialog().showModal();
}

const kbd = (key: string) => el("kbd", undefined, key);
$("cell-pop-hint").append(
  kbd(modKeyLabel),
  "-click the cell to open it in a window, where ",
  kbd(modKeyLabel),
  " ",
  kbd("F"),
  " searches only this value",
);
