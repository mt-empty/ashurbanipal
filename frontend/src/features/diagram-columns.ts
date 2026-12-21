import { $, el } from "../core/dom.js";
import { refFor, scopeRef } from "../core/state.js";
import { readStored, writeStored } from "../core/storage.js";
import type { Column, ColumnPair, ForeignKeyEntry, StructureResponse, TableRef } from "../core/types.js";
import { fkTarget, keyDescription, refTarget } from "../lib/column-key.js";
import type { DiagramTableName } from "../lib/diagram-graph.js";
import { isSameDiagramTable } from "../lib/diagram-reach.js";
import { plural } from "../lib/format.js";
import { near } from "../lib/table-ref.js";
import { keyIcon, typeChip } from "./column-parts.js";
import { cachedColumns, tableColumns } from "./join-catalog.js";
import { tableStructure } from "./structure.js";

// ---- schema diagram: the side panel with every column of one table, the
// selected one or the one the diagram is drawn around. ----

const panel = $("diagram-columns");
const toggle = $<HTMLButtonElement>("diagram-columns-btn");

// Like the theme, one choice for every mount and schema. Stored only while hidden.
const COLUMNS_KEY = "ashurbanipal_diagram_columns";
// Long enough that typing in the find box doesn't ask for each table it passes.
const ASK_DELAY_MS = 150;

let table: DiagramTableName | null = null;
let schemaKeys: readonly ForeignKeyEntry[] = [];
let askTimer = 0;
// An answer is shown only for the latest table.
let panelToken = 0;

interface CompositeKey {
  target: TableRef;
  columns: ColumnPair[];
}

// A table's keys of several columns, which its columns' `references` leave out, by
// member column. The structure has them all; the diagram's keys, at hand sooner, lack
// a partition's copies and those between two tables outside the schema in view.
function compositeKeys(owner: DiagramTableName, structure: StructureResponse | null): Map<string, CompositeKey> {
  const ref = refFor(owner);
  const keys: CompositeKey[] = [
    ...schemaKeys
      .filter((k) => isSameDiagramTable(k, owner))
      .map((k) => ({ target: refFor(k.references), columns: k.columns })),
    ...(structure?.constraints.foreign_keys ?? []).map((k) => ({
      target: near(ref, k.schema, k.table),
      columns: k.columns,
    })),
  ];
  const byColumn = new Map<string, CompositeKey>();
  for (const key of keys) {
    if (key.columns.length < 2) continue;
    for (const { from } of key.columns) if (!byColumn.has(from)) byColumn.set(from, key);
  }
  return byColumn;
}

// As the diagram's boxes name it: with its schema only when that is not the one in view.
function nameInView({ schema, table }: TableRef): DiagramTableName {
  return schema === null || schema === scopeRef().schema ? { table } : { table, schema };
}

function columnRow(owner: DiagramTableName, col: Column, composite?: CompositeKey): HTMLElement {
  const text = el("div", "dg-col-text");
  text.append(el("span", "dg-col-name", col.name), typeChip(col));
  let key = keyDescription(col, composite && { ...nameInView(composite.target), columns: composite.columns });
  if (col.references) {
    const { schema, table, column } = col.references;
    const references = { ...nameInView(near(refFor(owner), schema, table)), column };
    key = keyDescription({ ...col, references });
    text.append(el("span", "dg-col-ref", `→\u00a0${refTarget(references)}`));
  } else if (composite) {
    const to = composite.columns.map((c) => c.to).join(", ");
    text.append(el("span", "dg-col-ref", `→\u00a0${fkTarget(nameInView(composite.target))} (${to})`));
  }
  const li = el("li");
  li.append(keyIcon(key), text);
  if (key) li.title = key.label;
  return li;
}

function fillPanel(...content: HTMLElement[]): void {
  const heading = el("h3", "", table ? fkTarget(table) : "columns");
  panel.replaceChildren(heading, ...content);
}

function showColumns(
  owner: DiagramTableName,
  columns: readonly Column[],
  structure: StructureResponse | null = null,
): void {
  const composites = compositeKeys(owner, structure);
  const list = el("ul");
  list.append(...columns.map((c) => columnRow(owner, c, composites.get(c.name))));
  fillPanel(el("p", "", plural(columns.length, "column", "columns")), list);
}

async function askColumns(owner: DiagramTableName): Promise<void> {
  const token = ++panelToken;
  const ref = refFor(owner);
  const structure = tableStructure(ref).catch((e: unknown) => {
    console.warn("ashurbanipal: the diagram could not read a table's composite keys", e);
    return null;
  });
  try {
    const columns = await tableColumns(ref);
    if (token !== panelToken) return;
    showColumns(owner, columns);
    const read = await structure;
    if (read && token === panelToken) showColumns(owner, columns, read);
  } catch (e) {
    if (token === panelToken) fillPanel(el("p", "", (e as Error).message));
  }
}

function refreshPanel(): void {
  panelToken++;
  clearTimeout(askTimer);
  if (panel.hidden) return;
  panel.scrollTop = 0;
  const owner = table;
  if (!owner) {
    fillPanel(el("p", "", "Click a table to see its columns."));
    return;
  }
  const known = cachedColumns(refFor(owner));
  if (known) showColumns(owner, known);
  else fillPanel(el("p", "", "loading…"));
  askTimer = window.setTimeout(() => askColumns(owner), ASK_DELAY_MS);
}

/** Shows a table's columns beside the schema diagram, or a hint when `next` is null. */
export function showDiagramColumns(next: DiagramTableName | null, keys: readonly ForeignKeyEntry[]): void {
  schemaKeys = keys;
  if (next && table && isSameDiagramTable(next, table)) return;
  table = next;
  refreshPanel();
}

/** Empties the columns panel, for a closed or newly opened schema diagram. */
export function clearDiagramColumns(): void {
  table = null;
  refreshPanel();
}

function setPanelShown(shown: boolean): void {
  panel.hidden = !shown;
  const label = shown ? "Hide the columns" : "Show the columns";
  toggle.setAttribute("aria-label", label);
  toggle.title = label;
  refreshPanel();
}

toggle.onclick = () => {
  const shown = panel.hidden !== false;
  writeStored(COLUMNS_KEY, shown ? null : "hidden");
  setPanelShown(shown);
};
setPanelShown(readStored(COLUMNS_KEY) !== "hidden");
