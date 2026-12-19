import { $, copyText, flashIcon, setStatus } from "../core/dom.js";
import { hiddenColumns } from "../core/state.js";
import type { Column, ViewData } from "../core/types.js";
import { toTsv } from "../lib/tsv.js";
import { columnKey } from "./join-view.js";

// The page the grid shows. The last fetched page can differ: a load whose draw was
// superseded, or that failed after it, leaves the old rows on screen.
let drawn: ViewData | null = null;

const pop = $("copy-pop");
const menuBtn = $("copy-menu-btn");

// Callers act only while the grid is unlocked: locked, the stored hidden set is
// the incoming view's, not the drawn page's.
function visibleColumns(): Column[] {
  const hidden = new Set(hiddenColumns());
  return (drawn?.columns ?? []).filter((c) => !hidden.has(c.name));
}

function canCopyRows(): boolean {
  return (drawn?.rows.length ?? 0) > 0 && visibleColumns().length > 0;
}

function syncRowsItem(): void {
  const total = drawn?.columns.length ?? 0;
  const shown = visibleColumns().length;
  const rows = drawn?.rows.length ?? 0;
  const columns = shown === total ? `${total} ${total === 1 ? "column" : "columns"}` : `${shown} of ${total} columns`;
  $("copy-pop-rows-note").textContent = `${rows} ${rows === 1 ? "row" : "rows"} · ${columns}`;
  $<HTMLButtonElement>("copy-pop-rows").disabled = !canCopyRows();
}

// While the grid is locked it shows another view than the URL and the state, so nothing here may act.
export function syncCopyButtons(locked: boolean): void {
  $<HTMLButtonElement>("copy-menu-btn").disabled = locked || drawn === null;
  $<HTMLButtonElement>("copy-rows").disabled = locked || !canCopyRows();
  if (pop.matches(":popover-open")) syncRowsItem();
}

export function noteDrawnPage(data: ViewData): void {
  drawn = data;
  if (pop.matches(":popover-open")) syncRowsItem();
}

function copyRows(feedback: HTMLElement): void {
  if (!canCopyRows()) {
    flashIcon(feedback.querySelector<HTMLElement>(".copy-icon") ?? feedback, "✗");
    setStatus("copy failed", feedback);
    return;
  }
  const columns = visibleColumns();
  const text = toTsv(
    columns.map((c) => columnKey(c)),
    (drawn?.rows ?? []).map((row) => columns.map((c) => row[c.name] ?? null)),
  );
  copyText(text, feedback);
}

function openRawJson(): void {
  $("payload-pre").textContent = JSON.stringify(drawn, null, 2);
  $<HTMLDialogElement>("payload-dialog").showModal();
}

function closeMenu(): void {
  if (pop.matches(":popover-open")) pop.hidePopover();
  menuBtn.focus();
}

pop.addEventListener("beforetoggle", (e) => {
  if ((e as ToggleEvent).newState === "open") syncRowsItem();
});

// A menu item closes the menu first, so its ✓/✗ shows on the ▾ that keeps focus.
$("copy-rows").onclick = () => copyRows($("copy-rows"));
$("copy-pop-rows").onclick = () => {
  closeMenu();
  copyRows(menuBtn);
};
$("copy-pop-link").onclick = () => {
  closeMenu();
  copyText(location.href, menuBtn);
};
$("copy-pop-json").onclick = () => {
  closeMenu();
  openRawJson();
};
$("payload-copy").onclick = () => copyText($("payload-pre").textContent ?? "", $("payload-copy"));
