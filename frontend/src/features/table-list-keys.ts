import { $, isComposing } from "../core/dom.js";
import { nextStartingWith, stepIndex } from "../lib/list-keys.js";
import { revealInPanel, tablesPanelOpen } from "./tables-panel.js";

// ---- the table list is one Tab stop: Tab enters at the entry in view, and
// keys move between the entries (tables, then joins). Moving opens nothing. ----
const list = $("tables");

// The entries on show. "+ N more" is not one; it stays a Tab stop of its own.
const entries = (): HTMLElement[] => [
  ...list.querySelectorAll<HTMLElement>("li:not([hidden]) > :is(a, button):not(#tables-more)"),
];

/** Makes one entry the Tab stop: `focused` if it is one, else the one in view, else the first. */
export function syncTabStop(focused: EventTarget | null = document.activeElement): void {
  const shown = entries();
  const stop = shown.find((e) => e === focused) ?? shown.find((e) => e.classList.contains("active")) ?? shown[0];
  for (const e of list.querySelectorAll<HTMLElement>('[tabindex="0"]')) if (e !== stop) e.tabIndex = -1;
  if (stop) stop.tabIndex = 0;
}

/** Focuses `entry`, or the list's Tab stop without one. */
export function focusEntry(entry?: HTMLElement): void {
  const to = entry ?? list.querySelector<HTMLElement>('[tabindex="0"]');
  if (!to) return;
  const inPanel = tablesPanelOpen();
  // The browser would scroll the page too, since the panel runs below its bottom edge.
  to.focus({ preventScroll: inPanel });
  if (inPanel) revealInPanel(to);
}

function destination(e: KeyboardEvent, shown: HTMLElement[], at: number): HTMLElement | undefined {
  if (e.key.length === 1) {
    const tables = shown.filter((s) => s.dataset.table !== undefined);
    const names = tables.map((t) => t.dataset.table as string);
    // From a join, the search starts over at the first table.
    return tables[nextStartingWith(names, e.key, tables.indexOf(shown[at]))];
  }
  if (e.shiftKey) return undefined;
  const chips = !tablesPanelOpen();
  if (e.key === "ArrowDown" || (chips && e.key === "ArrowRight")) return shown[stepIndex(at, shown.length, 1)];
  if (e.key === "ArrowUp" || (chips && e.key === "ArrowLeft")) return shown[stepIndex(at, shown.length, -1)];
  if (e.key === "Home") return shown[0];
  if (e.key === "End") return shown.at(-1);
  return undefined;
}

list.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || isComposing(e)) return;
  const shown = entries();
  const at = shown.indexOf(e.target as HTMLElement);
  if (at < 0) return;
  const to = destination(e, shown, at);
  if (!to) return;
  e.preventDefault();
  focusEntry(to);
});
list.addEventListener("focusin", (e) => syncTabStop(e.target));
list.addEventListener("focusout", (e) => syncTabStop(e.relatedTarget));
