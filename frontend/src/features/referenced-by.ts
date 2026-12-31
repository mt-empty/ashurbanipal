import { api } from "../core/api.js";
import { $, el } from "../core/dom.js";
import { tableInView } from "../core/state.js";
import type { ReferencedByEntry, TableRef } from "../core/types.js";
import { fkTarget } from "../lib/column-key.js";
import { createPromiseCache } from "../lib/promise-cache.js";
import { near, refKey, tableParams } from "../lib/table-ref.js";
import { type RowOf, rowClauses } from "./column-parts.js";
import type { Wrap } from "./filter-ui.js";
import { anchorOf, anchorPopover, sameRowCell } from "./grid-anchor.js";
import { returnFocusOnClose } from "./popover-focus.js";
import { navigateWithSeededFilter } from "./view-history.js";

// ---- "referenced by": the incoming FKs that target the viewed table
// (spec/protocol.md §5.9, the reverse of a column's `references`). One
// renderer drives both surfaces — the PK-cell popover and the record
// dialog section — differing only in the container and how it dismisses.
// The drill-in reuses navigateWithSeededFilter, reversed: switch to the
// referencing table and seed `from = row[to]` per column pair. ----

// §5.9 is catalog-only and row-independent — the answer is the same for
// every row of a table — so the result is memoised per (source, schema,
// table). The key namespaces scope, so a source/schema switch invalidates
// implicitly; the refresh button clears it for mid-session DDL.
const cache = createPromiseCache<ReferencedByEntry[]>();

export function clearReferencedByCache(): void {
  cache.clear();
}

export function fetchReferencedBy(ref: TableRef): Promise<ReferencedByEntry[]> {
  return cache.get(refKey(ref), () =>
    api<{ referenced_by: ReferencedByEntry[] }>(`/tables/referenced-by?${tableParams(ref)}`).then(
      (d) => d.referenced_by,
    ),
  );
}

export function peekReferencedBy(ref: TableRef): ReferencedByEntry[] | undefined {
  return cache.peek(refKey(ref));
}

// Drops a response overtaken by a newer call for the same container. Per container, so the popover
// and the record dialog never discard each other's response.
const renderTokens = new Map<HTMLElement, number>();

function msg(text: string): HTMLParagraphElement {
  const p = el("p", "refby-empty", text);
  return p;
}

// Only called when no `to` value is null, so every pair has an expressible `=` clause.
function drillInClause(entry: ReferencedByEntry, of: RowOf): string {
  return rowClauses(
    of,
    entry.columns.map((c) => ({ column: c.from, from: c.to })),
  );
}

function renderList(
  container: HTMLElement,
  target: TableRef,
  entries: ReferencedByEntry[],
  of: RowOf,
  act: Wrap,
  column: string | undefined,
): void {
  const { row } = of;
  if (entries.length === 0) {
    container.replaceChildren(msg("nothing references this table"));
    return;
  }
  container.replaceChildren(
    ...entries.flatMap((entry): HTMLElement[] => {
      const label = fkTarget(entry);
      const btn = el("button");
      btn.type = "button";
      btn.className = "refby-entry";
      btn.textContent = `→ ${label} (${entry.columns.map((c) => c.from).join(", ")})`;
      const nullPair = entry.columns.find((c) => row[c.to] == null);
      if (nullPair) {
        btn.disabled = true;
        // `to` names a column absent from `row` itself (not merely null-valued)
        // when the referenced table has no declared primary key — the backend
        // falls back to SQLite's implicit rowid (spec/protocol.md §5.9), which
        // /api/tables/data never exposes as a column. Distinct from a genuine
        // NULL in a real column, which the row data does carry.
        btn.title =
          nullPair.to in row
            ? `${nullPair.to} is null in this row — no filter is expressible`
            : "this table has no primary key — no filter is expressible";
      } else {
        const clause = drillInClause(entry, of);
        btn.title = `go to ${label} where ${clause}`;
        // A referrer's `schema` is relative to the table it references (spec/protocol.md §5.9).
        btn.onclick = act(() => navigateWithSeededFilter(near(target, entry.schema, entry.table), clause));
      }
      const single = singleColumnButton(target, entry, of, act, column);
      if (!single) return [btn];
      // Focus can't open a disabled line's side menu, so its option stays an indented line.
      if (btn.disabled) return [btn, single];
      const wrap = el("div", "refby-row");
      wrap.append(btn, single);
      return [wrap];
    }),
  );
}

// Beside a composite key: the same drill-in on the clicked column's pair alone.
// styles.css shows it as a side menu while its row is the open one.
function singleColumnButton(
  target: TableRef,
  entry: ReferencedByEntry,
  of: RowOf,
  act: Wrap,
  column: string | undefined,
): HTMLButtonElement | null {
  const pair = entry.columns.length > 1 ? entry.columns.find((c) => c.to === column) : undefined;
  const value = pair && of.row[pair.to];
  if (!pair || value == null) return null;
  const clause = rowClauses(of, [{ column: pair.from, from: pair.to }]);
  const btn = el("button", "refby-entry refby-single");
  btn.append(el("span", undefined, `only ${pair.from} = ${value}`));
  btn.type = "button";
  btn.title = `go to ${fkTarget(entry)} where ${clause}`;
  btn.onclick = act(() => navigateWithSeededFilter(near(target, entry.schema, entry.table), clause));
  return btn;
}

// ---- the side menu: one row's is open at a time. The first opens at once; a
// pointer leaving its row has SWITCH_DELAY_MS to reach the menu, so crossing
// another row on the way does not swap it. Focus switches at once, and a
// focused menu stays: hiding it would drop focus to the page. ----

const SWITCH_DELAY_MS = 150;
const pop = $("refby-pop");
let openRow: Element | null = null;
let switchTimer: ReturnType<typeof setTimeout> | undefined;

function setOpenRow(row: Element | null): void {
  clearTimeout(switchTimer);
  openRow?.classList.remove("open");
  openRow = row;
  if (!row) return;
  const { left, right } = pop.getBoundingClientRect();
  row.classList.toggle("more-room-left", left > window.innerWidth - right);
  row.classList.add("open");
}

function pointTo(row: Element | null): void {
  clearTimeout(switchTimer);
  if (pop.querySelector(".refby-row .refby-single:focus")) return;
  const next = row ?? pop.querySelector(".refby-row:focus-within");
  if (next === openRow) return;
  if (openRow === null) setOpenRow(next);
  else switchTimer = setTimeout(() => setOpenRow(next), SWITCH_DELAY_MS);
}

const rowOf = (e: Event) => (e.target as Element).closest(".refby-row");
pop.addEventListener("pointerover", (e) => {
  // The pop-up's own edge and scrollbar lie between a row and its menu.
  if (e.target === pop) clearTimeout(switchTimer);
  else pointTo(rowOf(e));
});
pop.addEventListener("pointerleave", () => pointTo(null));
pop.addEventListener("focusin", (e) => setOpenRow(rowOf(e)));

// `table` is the row's own: a slow switch can change the view behind an open record. `act` wraps each
// link's click. `column` is the clicked cell's; the record view has none.
export function renderReferencedBy(
  container: HTMLElement,
  table: TableRef,
  of: RowOf,
  act: Wrap,
  column?: string,
): void {
  const token = (renderTokens.get(container) ?? 0) + 1;
  renderTokens.set(container, token);
  setOpenRow(null);
  const hit = peekReferencedBy(table);
  if (hit) {
    renderList(container, table, hit, of, act, column);
    return;
  }
  container.replaceChildren(msg("loading…"));
  fetchReferencedBy(table)
    .then((entries) => {
      if (renderTokens.get(container) !== token) return;
      renderList(container, table, entries, of, act, column);
    })
    .catch((e) => {
      if (renderTokens.get(container) !== token) return;
      container.replaceChildren(msg((e as Error).message));
    });
}

returnFocusOnClose($("refby-pop"), () => anchorOf($("refby-pop")));

// Surface A: anchor the popover to the clicked PK cell (mirror of the
// FK-cell click). Separate anchor-name from #cell-pop's — both can be
// resolved from one render pass.
export function openReferencedByPopover(e: MouseEvent, of: RowOf, column: string): void {
  // Only offered in a table view: a join row has several tables.
  const table = tableInView();
  if (table === null) return;
  const cell = e.currentTarget as HTMLElement;
  anchorPopover($("refby-pop"), "--refby-anchor", cell, sameRowCell(of.row, cell));
  // `source` puts the pop-up after its cell in Tab order.
  $("refby-pop").showPopover({ source: cell });
  const act: Wrap = (run) => () => {
    $("refby-pop").hidePopover();
    run();
  };
  renderReferencedBy($("refby-pop-list"), table, of, act, column);
}
