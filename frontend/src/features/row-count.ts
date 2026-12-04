import { ApiError, api } from "../core/api.js";
import { $, reportError, setStatus } from "../core/dom.js";
import { currentRequest, scopeRef, scopeSettled, state, type ViewRequest, viewKey } from "../core/state.js";
import { formatClock } from "../lib/format.js";
import { scopeParams } from "../lib/table-ref.js";
import { joinWire } from "./join-catalog.js";

// The exact count behind the button at the end of the filter field
// (spec/protocol.md §5.12). It belongs to one scope, view and applied filter;
// a load that changes any of them clears it.

type Phase = "idle" | "counting" | "done" | "stale" | "slow";

const filterInput = $<HTMLInputElement>("filter");
const button = $<HTMLButtonElement>("count-btn");
const result = $("count-result");
const again = $<HTMLButtonElement>("count-again");

const numberFormat = new Intl.NumberFormat("en");

let phase: Phase = "idle";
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

function countKey(req: ViewRequest): string {
  return JSON.stringify([scopeRef(), viewKey(req.view), req.filter ? req.ast : []]);
}

async function countPath(req: ViewRequest): Promise<string> {
  const params = scopeParams(scopeRef());
  if (req.filter) params.set("filter", JSON.stringify(req.ast));
  if (req.view.kind === "join") {
    params.set("join", await joinWire(req.view.def));
    return `/tables/join/count?${params}`;
  }
  params.set("table", req.view.table);
  return `/tables/count?${params}`;
}

// The count is of the applied filter, so text not yet applied has none.
function filterEdited(): boolean {
  return filterInput.value.trim() !== state.filter.trim();
}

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
    button.textContent = state.filter ? "count matches" : "count rows";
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
  number.textContent = numberFormat.format(count);
  result.replaceChildren(number, ` ${state.filter ? "match" : count === 1 ? "row" : "rows"}`);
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
  const one = n === 1;
  if (state.filter) return `${numberFormat.format(n)} ${one ? "row matches" : "rows match"}`;
  return `${numberFormat.format(n)} ${one ? "row" : "rows"}`;
}

// Focus follows whichever control the new phase shows, so a keyboard user is not dropped to <body>.
function keepFocus(had: boolean): void {
  if (!had) return;
  const target = !button.hidden ? button : !again.hidden ? again : result;
  target.focus({ preventScroll: true });
}

async function runCount(): Promise<void> {
  // Only the view, scope and filter in sight: a load still on its way has not replaced them yet.
  const req = currentRequest();
  if (phase === "counting" || req === null || !scopeSettled() || countKey(req) !== key || filterEdited()) return;
  const hadFocus = $("row-count").contains(document.activeElement);
  dropCount();
  const mine = seq;
  const abort = new AbortController();
  inFlight = abort;
  setPhase("counting");
  keepFocus(hadFocus);
  setStatus("counting rows…");
  const settled = (next: Phase) => {
    const focused = $("row-count").contains(document.activeElement);
    setPhase(next);
    keepFocus(focused);
  };
  try {
    const { count: n } = await api<{ count: number }>(await countPath(req), { signal: abort.signal });
    if (mine !== seq) return;
    inFlight = null;
    count = n;
    countedAt = new Date();
    settled("done");
    setStatus(announcement(n));
  } catch (e) {
    if (mine !== seq) return;
    inFlight = null;
    setStatus("");
    if (e instanceof ApiError && e.code === "query_timeout") {
      settled("slow");
      return;
    }
    settled("idle");
    reportError(e);
  }
}

/** After each rendered load: a new scope, view or filter clears the count; a refresh marks it stale. */
export function syncRowCount(req: ViewRequest | null, refreshed: boolean): void {
  const next = req === null || !scopeSettled() ? null : countKey(req);
  if (next !== key) {
    key = next;
    dropCount();
    setPhase("idle");
  } else if (refreshed && phase === "done") {
    setPhase("stale");
  } else {
    render();
  }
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
  if (phase === "idle") {
    render();
    return;
  }
  if (!filterEdited()) return;
  dropCount();
  setPhase("idle");
});
