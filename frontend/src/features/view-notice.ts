import { moveFocusToTable } from "../bootstrap/table-focus.js";
import { $, el } from "../core/dom.js";
import {
  chosenScope,
  scopeIdentity,
  startTable,
  state,
  tableNameInView,
  type ViewRequest,
  viewKey,
} from "../core/state.js";
import type { QueryWarnings, Swap } from "../core/types.js";
import { takeUrlIntent } from "../core/url-intent.js";
import { buildFallbackNote, type NoteSegment, swapsFrom } from "../lib/fallback-note.js";
import { plural } from "../lib/format.js";

// Unlike #join-notice this survives a reload of the same view, so a refresh
// keeps it; any change of source, schema, view or filter drops it.

let shownFor: string | null = null;
let shownSwaps: Swap[] = [];
let placeLabel: string | null = null;
let customText: string | null = null;

function noticeKey(view: ViewRequest["view"] | null, filter: string): string {
  return JSON.stringify([scopeIdentity(), viewKey(view), filter]);
}

function render(segment: NoteSegment): Node {
  if ("code" in segment) return el("code", undefined, segment.code);
  if ("label" in segment) return el("span", "tag", segment.label);
  return document.createTextNode(segment.text);
}

function clearViewNotice(): void {
  shownFor = null;
  customText = null;
  moveFocusToTable($("view-notice"));
  $("view-notice").hidden = true;
}

function renderNote(): void {
  $("view-notice-text").replaceChildren(
    ...(customText === null
      ? buildFallbackNote(shownSwaps, tableNameInView(), placeLabel).map(render)
      : [document.createTextNode(customText)]),
  );
}

// A plain note for the view on screen; like the fallback note it drops on any view change.
export function showViewNotice(text: string): void {
  customText = text;
  shownFor = noticeKey(state.view, state.filter);
  $("view-notice").hidden = false;
  renderNote();
}

// The view and filter offerViewNotice last ran for.
let offeredFor: string | null = null;

// A plain note offered once per view and filter, so a sort, refresh or other
// page keeps it or its dismissal. It gives way to any note already up. Rows of
// a later page, or a count, may be the first to have one.
export function offerViewNotice(text: string | null): void {
  const key = noticeKey(state.view, state.filter);
  if (text === null || key === offeredFor) return;
  offeredFor = key;
  if (shownFor !== key) showViewNotice(text);
}

// What the database warned about while running the filter or join, in its own words.
export function databaseWarning(warnings: QueryWarnings | undefined): string | null {
  if (!warnings) return null;
  const { first, count } = warnings;
  const gave = `The database gave ${plural(count, "warning", "warnings")}.`;
  if (first === "") return gave;
  return count === 1 ? `The database warned: ${first}` : `${gave} The first: ${first}`;
}

// Called once the boot load settles: whatever the URL asked for that the page
// did not end up on gets the note, over any plain note. Ends the URL-intent window either way.
export function showBootFallbackNote(): void {
  shownSwaps = swapsFrom(takeUrlIntent(), {
    // A name with nothing to choose from (not in the URL either) is no swap.
    ...chosenScope(),
    table: startTable(state.view),
    filter: state.filter || null,
  });
  if (shownSwaps.length === 0) return;
  customText = null;
  shownFor = noticeKey(state.view, state.filter);
  $("view-notice").hidden = false;
  renderNote();
}

// The instance's own label, once /api/siblings reports one, replaces "here".
export function setNoticePlace(label: string | null): void {
  if (label === placeLabel) return;
  placeLabel = label;
  if (shownFor !== null) renderNote();
}

export function syncViewNotice(req: ViewRequest | null): void {
  const key = noticeKey(req?.view ?? null, req?.filter ?? "");
  if (shownFor !== null && shownFor !== key) clearViewNotice();
  // Coming back to a filter offers its note again.
  if (offeredFor !== key) offeredFor = null;
}

$("view-notice-close").onclick = clearViewNotice;
