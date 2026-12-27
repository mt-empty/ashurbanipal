import { ApiError, api } from "../core/api.js";
import { $, reportError, setStatus } from "../core/dom.js";
import { type ShownRequest, scopeSettled, viewKey } from "../core/state.js";
import type { QueryWarnings } from "../core/types.js";
import { formatClock, formatCount, plural } from "../lib/format.js";
import { scopeParams } from "../lib/table-ref.js";
import { joinWire } from "./join-catalog.js";
import { databaseWarning, offerViewNotice } from "./view-notice.js";

// The exact count behind the button at the end of the filter field
// (spec/protocol.md §5.12). It counts the request whose rows are on screen, so
// a load that renders another scope, view or filter clears it, and a failed one
// leaves it alone.

type Phase = "idle" | "counting" | "done" | "stale" | "slow";

const filterInput = $<HTMLInputElement>("filter");
const button = $<HTMLButtonElement>("count-btn");
const result = $("count-result");
const again = $<HTMLButtonElement>("count-again");

let phase: Phase = "idle";
let shown: ShownRequest | null = null;
let key: string | null = null;
let count = 0;
let countedAt = new Date(0);
// Bumped on every reset, so an answer to an earlier click is dropped (R14).
let seq = 0;
let inFlight: AbortController | null = null;
let listener: (() => void) | null = null;

// A reset also stops the count it drops, so repeated clicks never stack full scans on the server.
function dropCount(): void {
  seq++;
  inFlight?.abort();
  inFlight = null;
}

function countKey(req: ShownRequest): string {
  return JSON.stringify([req.scope, viewKey(req.view), req.filter ? req.ast : []]);
}

async function countPath(req: ShownRequest): Promise<string> {
  const params = scopeParams(req.scope);
  if (req.filter) params.set("filter", JSON.stringify(req.ast));
  if (req.view.kind === "join") {
    params.set("join", await joinWire(req.view.def));
    return `/tables/join/count?${params}`;
  }
  params.set("table", req.view.table);
  return `/tables/count?${params}`;
}

// The count is of the filter on screen, so other text in the field has none:
// typed and not yet applied, or applied and failed to load.
function filterEdited(): boolean {
  return shown !== null && filterInput.value.trim() !== shown.filter.trim();
}

function dropIfEdited(): boolean {
  if (phase === "idle" || !filterEdited()) return false;
  dropCount();
  setPhase("idle");
  return true;
}

const filtered = () => Boolean(shown?.filter);

function setPhase(next: Phase): void {
  phase = next;
  render();
  listener?.();
}

function render(): void {
  const counted = phase === "done" || phase === "stale";
  button.hidden = counted || phase === "slow";
  result.hidden = phase === "idle" || phase === "counting";
  again.hidden = phase !== "stale" && phase !== "slow";
  result.classList.toggle("stale", phase === "stale");
  result.classList.toggle("slow", phase === "slow");
  // aria-disabled, not disabled, while counting: a disabled button would drop keyboard focus.
  button.toggleAttribute("aria-disabled", phase === "counting");
  if (phase === "counting") {
    button.disabled = false;
    button.removeAttribute("title");
    button.replaceChildren(spinner(), "counting…");
    return;
  }
  if (phase === "idle") {
    const edited = filterEdited();
    button.disabled = key === null || edited;
    if (edited) button.title = "apply the filter first";
    else button.removeAttribute("title");
    button.textContent = filtered() ? "count matches" : "count rows";
    return;
  }
  if (phase === "slow") {
    result.textContent = "too slow to count";
    result.title = "the database stopped the count at its time limit";
    again.title = "try again";
    again.setAttribute("aria-label", "try again");
    return;
  }
  const number = document.createElement("b");
  number.textContent = formatCount(count);
  result.replaceChildren(number, ` ${filtered() ? "match" : count === 1 ? "row" : "rows"}`);
  result.title =
    phase === "stale"
      ? `counted at ${formatClock(countedAt)}; rows may have changed since`
      : `counted at ${formatClock(countedAt)}`;
  again.title = "count again";
  again.setAttribute("aria-label", "count again");
}

function spinner(): HTMLElement {
  const el = document.createElement("span");
  el.className = "count-spinner";
  el.setAttribute("aria-hidden", "true");
  return el;
}

function announcement(n: number): string {
  return filtered() ? plural(n, "row matches", "rows match") : plural(n, "row", "rows");
}

// Focus follows whichever control the new phase shows, so a keyboard user is not dropped to <body>.
function keepFocus(had: boolean): void {
  if (!had) return;
  const target = !button.hidden ? button : !again.hidden ? again : result;
  target.focus({ preventScroll: true });
}

async function runCount(): Promise<void> {
  const req = shown;
  if (phase === "counting" || req === null || !scopeSettled() || filterEdited()) return;
  const hadFocus = $("row-count").contains(document.activeElement);
  dropCount();
  const mine = seq;
  const abort = new AbortController();
  inFlight = abort;
  setPhase("counting");
  keepFocus(hadFocus);
  setStatus("");
  const settled = (next: Phase) => {
    const focused = $("row-count").contains(document.activeElement);
    setPhase(next);
    keepFocus(focused);
  };
  try {
    const { count: n, warnings } = await api<{ count: number; warnings?: QueryWarnings }>(await countPath(req), {
      signal: abort.signal,
    });
    if (mine !== seq) return;
    inFlight = null;
    count = n;
    countedAt = new Date();
    // A refresh that rendered while the count ran may have changed the rows it counted.
    settled(shown?.refreshes === req.refreshes ? "done" : "stale");
    setStatus(announcement(n));
    offerViewNotice(databaseWarning(warnings));
  } catch (e) {
    if (mine !== seq) return;
    inFlight = null;
    if (e instanceof ApiError && e.code === "query_timeout") {
      settled("slow");
      return;
    }
    settled("idle");
    reportError(e);
  }
}

/** After each load: a new scope, view or filter clears the count; a refresh marks it stale. */
export function syncRowCount(req: ShownRequest | null): void {
  const refreshed = req !== null && shown !== null && req.refreshes !== shown.refreshes;
  shown = req;
  const next = req === null ? null : countKey(req);
  if (next !== key) {
    key = next;
    dropCount();
    setPhase("idle");
    return;
  }
  if (dropIfEdited()) return;
  if (refreshed && phase === "done") setPhase("stale");
  else render();
}

/** The exact row count of the view in sight, or null when none is known. */
export function knownCount(): number | null {
  return phase === "done" || phase === "stale" ? count : null;
}

export function onCountChange(fn: () => void): void {
  listener = fn;
}

button.addEventListener("click", () => void runCount());
again.addEventListener("click", () => void runCount());
filterInput.addEventListener("input", () => {
  if (!dropIfEdited() && phase === "idle") render();
});
