// ---- value window: one cell's value in a modal, opened by Ctrl/⌘-click on a
// cell that has a popup. The modal makes the page behind inert, so the
// browser's own find searches only this value. ----

import { $, copyText, el } from "../core/dom.js";
import { modKeyLabel } from "../core/platform.js";
import type { Column } from "../core/types.js";
import { rendersAsJson, warnBadJsonCell } from "../lib/format.js";
import { returnFocusToGrid } from "./grid-anchor.js";
import { displayName, filterColumn } from "./join-view.js";
import { jsonLeafActions, jsonTreeOf } from "./record-view.js";

// A tree when the value parses (the record view's rule), else plain text. Parse
// and render share one catch, so a malformed tree build degrades to plain text
// instead of throwing out of a click handler. `close` runs before a leaf's
// filter action, so the container is gone when the grid reloads.
export function fillValue(pre: HTMLElement, tree: HTMLElement, text: string, col: Column, close: () => void): void {
  let isJson = rendersAsJson(col, text);
  if (isJson) {
    try {
      const wrap = (run: () => void) => () => {
        close();
        run();
      };
      tree.replaceChildren(jsonTreeOf(col, text, jsonLeafActions(col, filterColumn(col), wrap)));
    } catch (err) {
      isJson = false;
      warnBadJsonCell(col, err);
    }
  }
  pre.hidden = isJson;
  tree.hidden = !isJson;
  if (!isJson) pre.textContent = text;
}

const dialog = () => $<HTMLDialogElement>("value-dialog");

// `where` names the table and row, or is empty when the view has no single row identity.
// `findCell` finds the opening cell again if a redraw replaced it.
export function openValueDialog(text: string, col: Column, where: string, findCell: () => HTMLElement | null): void {
  $("cell-pop").hidePopover();
  $("value-name").textContent = displayName(col);
  const type = $("value-type");
  type.textContent = col.type;
  type.title = col.type;
  $("value-where").textContent = where;
  $("value-where").hidden = where === "";
  const copy = $("value-copy");
  copy.onclick = () => copyText(text, copy);
  fillValue($("value-pre"), $("value-json"), text, col, () => dialog().close());
  returnFocusToGrid(dialog(), findCell);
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
