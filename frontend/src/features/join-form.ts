import { el } from "../core/dom.js";
import { manySchemas, refFor, schemaRefFor, state } from "../core/state.js";
import type { Column, PairOp, TableRef } from "../core/types.js";
import {
  addJoin,
  type Draft,
  type DraftJoin,
  type DraftPair,
  emptyPair,
  newDraft,
  removeJoin,
  setTableAt,
} from "../lib/join-draft.js";
import { JOIN_MAX_PAIRS, JOIN_MAX_TABLES, PAIR_OPS } from "../lib/join-dsl.js";
import { findForeignKey, keyBetween, likelyColumns, type PlacedColumn, truncateType } from "../lib/join-types.js";
import { distinctRefs, refKey, relatedTables } from "../lib/table-ref.js";
import { createDropdown, type DropdownOption, lastDropdownLabel, reattachOpenMenu } from "./dropdown.js";
import { cachedColumns, cachedTablesIn, tableColumns, tablesIn, tablesInFailure } from "./join-catalog.js";
import { fetchReferencedBy, peekReferencedBy } from "./referenced-by.js";

// The Form half of the join overlay: edits a Draft in place and tells
// the dialog when it changed. Menus and buttons re-render the form; typing in an
// alias box does not, so the caret stays put.

// A column menu longer than this gets a search box.
const SEARCHABLE_COLUMNS = 10;

type JoinColumn = PlacedColumn & { pos: number };

// A column menu's rows: the likely matches for the pair's `other` column, a line, then the rest.
function columnOptions(
  columns: readonly JoinColumn[],
  other: JoinColumn | undefined,
  name: (c: JoinColumn) => { value: string; label: string },
): DropdownOption[] {
  const { likely, rest } = likelyColumns(columns, other);
  return [...likely, ...rest].map((c, i) => {
    const key = other && keyBetween(c, other);
    return {
      ...name(c),
      note: truncateType(c.column.type),
      tag: key ? { text: "FK", title: key } : undefined,
      lineAbove: i > 0 && i === likely.length,
    };
  });
}

function textButton(text: string, className: string, label: string, run: () => void): HTMLButtonElement {
  const b = el("button", className, text);
  b.type = "button";
  b.setAttribute("aria-label", label);
  b.onclick = run;
  return b;
}

export interface JoinForm {
  setDraft(draft: Draft): void;
  draft(): Draft;
}

export function mountJoinForm(root: HTMLElement, onChange: () => void): JoinForm {
  let draft: Draft = newDraft("");
  let loadToken = 0;

  const slot = (pos: number): Draft | DraftJoin => (pos === 0 ? draft : draft.joins[pos - 1]);
  const tableAt = (pos: number): string => slot(pos).table;
  const refAt = (pos: number): TableRef => refFor(slot(pos));
  const nameAt = (pos: number): string => slot(pos).alias.trim() || tableAt(pos);
  const columnsAt = (pos: number): Column[] => (tableAt(pos) ? (cachedColumns(refAt(pos)) ?? []) : []);
  const columnOf = (pos: number, column: string): Column | undefined => columnsAt(pos).find((c) => c.name === column);

  const placed = (pos: number, column: Column): JoinColumn => ({ pos, table: refAt(pos), name: column.name, column });

  const earlierAt = (pos: number): { table: TableRef; columns: Column[] }[] =>
    Array.from({ length: pos }, (_, p) => ({ table: refAt(p), columns: columnsAt(p) }));

  function foreignKey(pos: number): DraftPair | null {
    const fk = findForeignKey(earlierAt(pos), refAt(pos), columnsAt(pos));
    return fk && { leftJoin: fk.at, leftColumn: fk.leftColumn, op: "=", rightColumn: fk.rightColumn };
  }

  const relatedAt = (pos: number): Map<string, string> =>
    relatedTables(earlierAt(pos).map((e) => ({ ...e, referrers: peekReferencedBy(e.table) })));

  // Tables whose columns could not be read the last time they were asked for.
  const unread = new Set<string>();
  const whyNoColumns = (positions: number[]): string => {
    const named = positions.filter((p) => tableAt(p) !== "").map((p) => refKey(refAt(p)));
    if (named.length === 0) return "choose a table first";
    return named.some((key) => unread.has(key)) ? "could not list columns" : "loading…";
  };

  const namedRefs = (): TableRef[] => distinctRefs([draft, ...draft.joins].filter((t) => t.table !== "").map(refFor));

  // Columns arrive lazily; a table whose lookup fails shows no columns rather than blocking the form.
  async function load(): Promise<void> {
    const missing = namedRefs().filter((r) => !cachedColumns(r));
    if (missing.length === 0) return;
    const token = ++loadToken;
    const results = await Promise.allSettled(missing.map(tableColumns));
    missing.forEach((r, i) => {
      if (results[i].status === "rejected") unread.add(refKey(r));
      else unread.delete(refKey(r));
    });
    // Re-rendering after only failures would ask again, forever.
    if (token !== loadToken) return;
    if (!results.some((r) => r.status === "fulfilled")) {
      reattachOpenMenu(root);
      return;
    }
    // A foreign key between the new table and an earlier one is suggested, not required.
    draft.joins.forEach((j, i) => {
      const first = j.on[0];
      const fk = first && first.leftColumn === "" && first.rightColumn === "" ? foreignKey(i + 1) : null;
      if (fk) j.on[0] = fk;
    });
    renderKeepingFocus(focusedLabel());
    onChange();
  }

  // Referrers only tag the table menu's rows, so they never hold up the columns.
  function loadReferrers(): void {
    for (const ref of namedRefs().filter((r) => !peekReferencedBy(r)))
      fetchReferencedBy(ref).then(
        () => reattachOpenMenu(root),
        () => {},
      );
  }

  const focusedLabel = (): string | null => {
    const active = document.activeElement;
    return active && root.contains(active) ? active.getAttribute("aria-label") : null;
  };

  function renderKeepingFocus(label: string | null): void {
    render();
    if (label) root.querySelector<HTMLElement>(`[aria-label="${CSS.escape(label)}"]`)?.focus();
  }

  const changed = (fromMenu = false): void => {
    renderKeepingFocus(fromMenu ? lastDropdownLabel() : focusedLabel());
    onChange();
  };

  // render() calls load(), which fills the pair for a table whose columns are not cached yet.
  const pickTable = (pos: number, table: string): void => {
    const at = setTableAt(draft, pos, table, slot(pos).schema);
    const join = draft.joins[at];
    if (join && join.table !== "") join.on = [foreignKey(at + 1) ?? emptyPair()];
    changed(true);
  };

  // Another schema's tables are asked for when it is picked, and an open menu fills in when they arrive.
  const listTables = (schema: string | undefined): void => {
    if (schema === undefined || schema === state.scope.schema || !state.schemas.includes(schema)) return;
    if (cachedTablesIn(schema) || tablesInFailure(schema)) return;
    const refresh = (): void => reattachOpenMenu(root);
    tablesIn(schemaRefFor(schema)).then(refresh, refresh);
  };

  // An absent schema is the scope's, whose tables are the chips.
  const tableOptions = (schema: string | undefined, pos: number): DropdownOption[] => {
    const tables = cachedTablesIn(schema);
    if (tables) {
      const related = relatedAt(pos);
      return tables.map((t) => {
        const title = related.get(refKey(refFor({ schema, table: t.name })));
        return { value: t.name, label: t.name, note: t.count, tag: title ? { text: "FK", title } : undefined };
      });
    }
    if (schema === undefined) return [];
    if (!state.schemas.includes(schema))
      return [{ value: "", label: `${schema} is not a listed schema`, blocked: true }];
    const failure = tablesInFailure(schema);
    if (failure) return [{ value: "", label: "could not list tables", note: failure, blocked: true }];
    return [{ value: "", label: "loading…", blocked: true }];
  };

  // A schema dropdown, starting on the scope's, then that schema's tables. The
  // schema dropdown is left out when the source lists one schema.
  const tablePicker = (name: string, t: Draft | DraftJoin, pos: number): HTMLElement[] => {
    const scope = state.scope.schema;
    const listed =
      t.schema === undefined || state.schemas.includes(t.schema) ? state.schemas : [...state.schemas, t.schema];
    const schema = t.schema ?? scope;
    listTables(t.schema);
    const table = createDropdown({
      ariaLabel: `${name} table`,
      options: () => tableOptions(t.schema, pos),
      value: t.table,
      display: t.table || undefined,
      placeholder: "choose a table",
      mono: true,
      searchable: true,
      onPick: (v) => {
        if (v !== t.table) pickTable(pos, v);
      },
    });
    // A table restored with a schema keeps its dropdown, so the schema can be changed back.
    if (!manySchemas() && t.schema === undefined) return [table];
    const schemas = createDropdown({
      ariaLabel: `${name} schema`,
      options: listed.map((s) => ({ value: s, label: s, note: s === scope ? "this schema" : undefined })),
      value: schema ?? "",
      placeholder: "schema",
      mono: true,
      searchable: state.schemas.length > 8,
      onPick: (v) => {
        if (v === schema) return;
        setTableAt(draft, pos, "", v === scope ? undefined : v);
        changed(true);
      },
    });
    return [schemas, el("span", "jmuted", "."), table];
  };

  const aliasInput = (value: string, label: string, set: (v: string) => void): HTMLInputElement => {
    const input = el("input", "j-alias");
    input.value = value;
    input.placeholder = "alias";
    input.spellcheck = false;
    input.autocomplete = "off";
    input.setAttribute("aria-label", label);
    input.oninput = () => {
      set(input.value);
      onChange();
    };
    return input;
  };

  // The controls of pair `k`; the first sits on the join's own line, later ones on a line each.
  function pairParts(join: DraftJoin, pos: number, pair: DraftPair, k: number): Node[] {
    const first = k === 0;
    const which = first ? "" : ` pair ${k + 1}`;
    const rightCol = columnOf(pos, pair.rightColumn);
    const leftCol = columnOf(pair.leftJoin, pair.leftColumn);
    const left = leftCol && placed(pair.leftJoin, leftCol);
    const right = rightCol && placed(pos, rightCol);
    const earlier = Array.from({ length: pos }, (_, p) => columnsAt(p).map((c) => placed(p, c))).flat();
    const leftOptions = columnOptions(earlier, right, (c) => ({
      value: `${c.pos}|${c.name}`,
      label: `${nameAt(c.pos)}.${c.name}`,
    }));
    const rightOptions = columnOptions(
      columnsAt(pos).map((c) => placed(pos, c)),
      left,
      (c) => ({ value: c.name, label: c.name }),
    );
    const parts: Node[] = [
      el("span", "j-kw", first ? "on" : "and"),
      createDropdown({
        ariaLabel: `join ${pos}${which}: column of an earlier table`,
        options: leftOptions,
        value: pair.leftColumn ? `${pair.leftJoin}|${pair.leftColumn}` : "",
        display: pair.leftColumn ? `${nameAt(pair.leftJoin)}.${pair.leftColumn}` : undefined,
        placeholder: "choose column",
        mono: true,
        searchable: leftOptions.length > SEARCHABLE_COLUMNS,
        empty: () => whyNoColumns(Array.from({ length: pos }, (_, p) => p)),
        onPick: (v) => {
          const [p, ...rest] = v.split("|");
          pair.leftJoin = Number(p);
          pair.leftColumn = rest.join("|");
          changed(true);
        },
      }),
      createDropdown({
        ariaLabel: `join ${pos}${which}: operator`,
        options: PAIR_OPS.map((op) => ({ value: op, label: op })),
        value: pair.op,
        placeholder: "=",
        mono: true,
        narrow: true,
        onPick: (v) => {
          pair.op = v as PairOp;
          changed(true);
        },
      }),
      createDropdown({
        ariaLabel: `join ${pos}${which}: column of ${nameAt(pos) || "this table"}`,
        options: rightOptions,
        value: pair.rightColumn,
        display: pair.rightColumn ? `${nameAt(pos)}.${pair.rightColumn}` : undefined,
        placeholder: "choose column",
        mono: true,
        searchable: rightOptions.length > SEARCHABLE_COLUMNS,
        empty: () => whyNoColumns([pos]),
        onPick: (v) => {
          pair.rightColumn = v;
          changed(true);
        },
      }),
    ];
    if (leftCol && rightCol) {
      parts.push(el("span", "j-types", `${truncateType(leftCol.type)} ${pair.op} ${truncateType(rightCol.type)}`));
    }
    if (!first) {
      parts.push(
        textButton("✕", "j-rm", `remove column pair from join ${pos}`, () => {
          join.on.splice(k, 1);
          changed();
        }),
      );
    }
    return parts;
  }

  function joinRow(join: DraftJoin, i: number): HTMLElement {
    const pos = i + 1;
    const box = el("div", "j-row");
    const head = el("div", "j-line");
    head.append(
      createDropdown({
        ariaLabel: `join ${pos} type`,
        options: [
          { value: "inner", label: "INNER" },
          { value: "left", label: "LEFT" },
        ],
        value: join.type,
        placeholder: "type",
        onPick: (v) => {
          join.type = v === "left" ? "left" : "inner";
          changed(true);
        },
      }),
      ...tablePicker(`join ${pos}`, join, pos),
      el("span", "j-kw", "as"),
      aliasInput(join.alias, `join ${pos} alias`, (v) => {
        join.alias = v;
      }),
    );
    box.appendChild(head);
    if (join.table !== "") {
      join.on.forEach((pair, k) => {
        const parts = pairParts(join, pos, pair, k);
        if (k === 0) head.append(...parts);
        else {
          const line = el("div", "j-line");
          line.append(...parts);
          box.appendChild(line);
        }
      });
      const first = join.on[0];
      const fk = foreignKey(pos);
      const suggested =
        fk &&
        first &&
        first.leftJoin === fk.leftJoin &&
        first.leftColumn === fk.leftColumn &&
        first.op === fk.op &&
        first.rightColumn === fk.rightColumn;
      const hint = el("p", "j-hint");
      if (suggested)
        hint.append(
          `Suggested from the foreign key ${nameAt(fk.leftJoin)}.${fk.leftColumn} → ${nameAt(pos)}.${fk.rightColumn}.`,
        );
      else if (fk) {
        hint.appendChild(
          textButton(
            `use the foreign key ${nameAt(fk.leftJoin)}.${fk.leftColumn} = ${nameAt(pos)}.${fk.rightColumn}`,
            "j-link",
            `use the foreign key between ${nameAt(fk.leftJoin)} and ${nameAt(pos)}`,
            () => {
              join.on = [fk];
              changed();
            },
          ),
        );
      }
      if (join.on.length < JOIN_MAX_PAIRS) {
        hint.appendChild(
          textButton("add another pair", "j-link", `add a column pair to join ${pos}`, () => {
            join.on.push(emptyPair());
            changed();
          }),
        );
        hint.append(el("span", "jmuted", `up to ${JOIN_MAX_PAIRS}`));
      }
      box.appendChild(hint);
    }
    head.appendChild(
      textButton("✕", "j-rm", `remove join ${pos}`, () => {
        removeJoin(draft, i);
        changed();
      }),
    );
    return box;
  }

  function columnCards(): HTMLElement | null {
    let total = 0;
    let picked = 0;
    const cards: HTMLElement[] = [];
    for (let pos = 0; pos <= draft.joins.length; pos++) {
      const cols = columnsAt(pos);
      if (cols.length === 0) continue;
      const chosen = draft.columns[pos];
      const count = chosen === null ? cols.length : chosen.length;
      total += cols.length;
      picked += count;
      const card = el("div", "j-card");
      const h = el("h3");
      const title = el("span", "j-card-name", nameAt(pos));
      const tally = el("span", undefined, `${count} of ${cols.length}`);
      const pick = (all: boolean) => () => {
        draft.columns[pos] = all ? null : [];
        changed();
      };
      h.append(
        title,
        tally,
        textButton("all", "cols-action", `select all ${nameAt(pos)} columns`, pick(true)),
        textButton("none", "cols-action", `select no ${nameAt(pos)} columns`, pick(false)),
      );
      card.appendChild(h);
      const boxes: HTMLInputElement[] = [];
      for (const c of cols) {
        const label = el("label");
        const box = el("input");
        box.type = "checkbox";
        box.checked = chosen === null || chosen.includes(c.name);
        box.dataset.col = c.name;
        box.setAttribute("aria-label", `${nameAt(pos)}.${c.name}`);
        box.onchange = () => {
          const names = boxes.filter((b) => b.checked).map((b) => b.dataset.col as string);
          draft.columns[pos] = names.length === cols.length ? null : names;
          changed();
        };
        boxes.push(box);
        label.append(box, c.name);
        card.appendChild(label);
      }
      cards.push(card);
    }
    if (cards.length === 0) return null;
    const wrap = el("div");
    const grid = el("div", "j-cols");
    grid.append(...cards);
    wrap.append(el("div", "jlab", `Columns · ${picked} of ${total}`), grid);
    return wrap;
  }

  function render(): void {
    const parts: HTMLElement[] = [];
    parts.push(el("div", "jlab", "Start from"));
    const start = el("div", "j-start");
    start.append(
      ...tablePicker("start", draft, 0),
      aliasInput(draft.alias, "start table alias", (v) => {
        draft.alias = v;
      }),
    );
    if (state.view?.kind === "table" && state.view.table === draft.table && draft.schema === undefined)
      start.append(el("span", "jmuted", "the table you are viewing"));
    parts.push(start);
    parts.push(el("div", "jlab", `Joins · ${draft.joins.length} of ${JOIN_MAX_TABLES - 1}`));
    draft.joins.forEach((j, i) => {
      parts.push(joinRow(j, i));
    });
    const add = el("p", "j-add");
    const full = draft.joins.length + 1 >= JOIN_MAX_TABLES;
    const addBtn = textButton("+ add table", "j-link", "add a table to the join", () => {
      addJoin(draft);
      changed();
    });
    addBtn.disabled = full;
    add.append(
      addBtn,
      " ",
      el(
        "span",
        "jmuted",
        full
          ? `Joins are limited to ${JOIN_MAX_TABLES} tables. Remove one to add another.`
          : "· inner and left joins only",
      ),
    );
    parts.push(add);
    const cards = columnCards();
    if (cards) parts.push(cards);
    root.replaceChildren(...parts);
    reattachOpenMenu(root);
    load();
    loadReferrers();
  }

  return {
    setDraft(next) {
      draft = next;
      render();
    },
    draft: () => draft,
  };
}
