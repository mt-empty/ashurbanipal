import { $ } from "../core/dom.js";
import type { ShownRequest } from "../core/state.js";

// Marks the filter field when its text is not the filter that produced the rows
// on screen: typed and not yet submitted, refused, or still loading.

const wrap = $("filter-wrap");
const input = $<HTMLInputElement>("filter");
const syntaxHelp = input.title;

let shown: ShownRequest | null = null;

function render(): void {
  const applied = shown?.filter.trim() ?? "";
  const unapplied = shown !== null && input.value.trim() !== applied;
  wrap.classList.toggle("unapplied", unapplied);
  input.title = unapplied
    ? `not applied: press Enter to apply\nshowing: ${applied || "all rows, no filter"}`
    : syntaxHelp;
}

/** After each load, whether it rendered or failed. */
export function syncFilterApplied(req: ShownRequest | null): void {
  shown = req;
  render();
}

input.addEventListener("input", render);
