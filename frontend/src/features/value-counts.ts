import { api } from "../core/api.js";
import { $ } from "../core/dom.js";
import { type ShownRequest, viewKey } from "../core/state.js";
import { scopeParams } from "../lib/table-ref.js";
import { joinWire } from "./join-catalog.js";

// Exact counts per value of one column over the rows on screen, behind the
// ▾ popover's `count values` button (spec/protocol.md §5.13). A load that
// renders another scope, view or filter closes the popover and drops a late
// answer; a refresh leaves the counts in place, marked stale.

export interface ValueCount {
  value: string | null;
  count: number;
}

export interface ValueCounts {
  values: ValueCount[];
  group_count: number;
  matching_rows: number;
}

let shown: ShownRequest | null = null;
let key: string | null = null;
// Bumped on every drop, so an answer to an earlier click is dropped (R14).
let seq = 0;
let inFlight: AbortController | null = null;
let onStale: (() => void) | null = null;

function countsKey(req: ShownRequest): string {
  return JSON.stringify([req.scope, viewKey(req.view), req.filter ? req.ast : []]);
}

async function valueCountsPath(req: ShownRequest, column: string, join: number | undefined): Promise<string> {
  const params = scopeParams(req.scope);
  if (req.filter) params.set("filter", JSON.stringify(req.ast));
  params.set("column", column);
  if (req.view.kind === "join") {
    params.set("join", await joinWire(req.view.def));
    params.set("column_join", String(join ?? 0));
    return `/tables/join/value-counts?${params}`;
  }
  params.set("table", req.view.table);
  return `/tables/value-counts?${params}`;
}

/** Stops the count in flight, so closing the popover never leaves a full scan running. */
export function dropValueCounts(): void {
  seq++;
  inFlight?.abort();
  inFlight = null;
}

/**
 * Counts `column` (of the join's table at `join` in a join view) over the rows on
 * screen. Resolves to null when a newer click, a close or a view switch dropped it;
 * `stale` when a refresh rendered while it ran.
 */
export async function countValues(
  column: string,
  join: number | undefined,
): Promise<{ counts: ValueCounts; stale: boolean } | null> {
  const req = shown;
  if (req === null) return null;
  dropValueCounts();
  const mine = seq;
  const abort = new AbortController();
  inFlight = abort;
  try {
    const counts = await api<ValueCounts>(await valueCountsPath(req, column, join), { signal: abort.signal });
    if (mine !== seq) return null;
    return { counts, stale: shown?.refreshes !== req.refreshes };
  } catch (e) {
    if (mine !== seq) return null;
    throw e;
  } finally {
    if (mine === seq) inFlight = null;
  }
}

/** Called when a refresh renders under counts already shown. */
export function onValueCountsStale(fn: () => void): void {
  onStale = fn;
}

/** After each load: a new scope, view or filter closes the popover and drops its count; a refresh marks it stale. */
export function syncValueCounts(req: ShownRequest | null): void {
  const refreshed = req !== null && shown !== null && req.refreshes !== shown.refreshes;
  shown = req;
  const next = req === null ? null : countsKey(req);
  if (next !== key) {
    key = next;
    dropValueCounts();
    $("cv-pop").hidePopover();
    return;
  }
  if (refreshed) onStale?.();
}
