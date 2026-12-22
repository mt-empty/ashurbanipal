import { $, el } from "../core/dom.js";
import { refFor, scopeRef } from "../core/state.js";
import { readStored, writeStored } from "../core/storage.js";
import type { Column, ForeignKeyEntry, StructureResponse, TableRef } from "../core/types.js";
import { compositeKeyOf, fkTarget, type KeyTarget, keyDescription, refTarget } from "../lib/column-key.js";
import type { DiagramTableName } from "../lib/diagram-graph.js";
import { isSameDiagramTable } from "../lib/diagram-reach.js";
import { plural } from "../lib/format.js";
import { near } from "../lib/table-ref.js";
import { keyIcon, typeChip } from "./column-parts.js";
import { cachedColumns, tableColumns } from "./join-catalog.js";
import { cachedStructure, tableStructure } from "./structure.js";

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

// Both sources, as neither has every key: the diagram's lack a partition's copies and
// those between two tables outside the schema in view, and MariaDB's structure lacks
// the keys of a role that can only read.
function compositeKeys(owner: DiagramTableName, structure?: StructureResponse): Map<string, KeyTarget> {
  const ref = refFor(owner);
  const declared = structure?.constraints.foreign_keys ?? [];
  return compositeKeyOf([
    ...schemaKeys
      .filter((k) => isSameDiagramTable(k, owner))
      .map(({ references, columns }) => ({ ...references, columns })),
    ...declared.map((k) => ({ ...nameInView(near(ref, k.schema, k.table)), columns: k.columns })),
  ]);
}

// As the diagram's boxes name it: with its schema only when that is not the one in view.
function nameInView({ schema, table }: TableRef): DiagramTableName {
  return schema === null || schema === scopeRef().schema ? { table } : { table, schema };
}

function columnRow(owner: DiagramTableName, col: Column, composite?: KeyTarget): HTMLElement {
  const references = col.references && {
    ...nameInView(near(refFor(owner), col.references.schema, col.references.table)),
    column: col.references.column,
  };
  const target = references
    ? refTarget(references)
    : composite && `${fkTarget(composite)} (${composite.columns.map((c) => c.to).join(", ")})`;
  const text = el("div", "dg-col-text");
  text.append(el("span", "dg-col-name", col.name), typeChip(col));
  if (target) text.append(el("span", "dg-col-ref", `→\u00a0${target}`));
  const key = keyDescription(references ? { ...col, references } : col, composite);
  const li = el("li");
  li.append(keyIcon(key), text);
  if (key) li.title = key.label;
  return li;
}

function fillPanel(...content: HTMLElement[]): void {
  const heading = el("h3", "", table ? fkTarget(table) : "columns");
  panel.replaceChildren(heading, ...content);
}

function showColumns(owner: DiagramTableName, columns: readonly Column[], structure?: StructureResponse): void {
  const composites = compositeKeys(owner, structure);
  const list = el("ul");
  list.append(...columns.map((c) => columnRow(owner, c, composites.get(c.name))));
  fillPanel(el("p", "", plural(columns.length, "column", "columns")), list);
}

async function askColumns(owner: DiagramTableName): Promise<void> {
  const ref = refFor(owner);
  const isStale = () => owner !== table;
  const asked = tableStructure(ref).catch((e: unknown) => {
    console.warn("ashurbanipal: the diagram could not read a table's composite keys", e);
  });
  try {
    const known = cachedColumns(ref);
    const columns = known ?? (await tableColumns(ref));
    if (isStale()) return;
    if (!known) showColumns(owner, columns);
    const structure = await asked;
    if (structure && !isStale()) showColumns(owner, columns, structure);
  } catch (e) {
    if (!isStale()) fillPanel(el("p", "", (e as Error).message));
  }
}

function refreshPanel(): void {
  clearTimeout(askTimer);
  if (panel.hidden) return;
  panel.scrollTop = 0;
  const owner = table;
  if (!owner) {
    fillPanel(el("p", "", "Click a table to see its columns."));
    return;
  }
  const ref = refFor(owner);
  const columns = cachedColumns(ref);
  const structure = cachedStructure(ref);
  if (columns) showColumns(owner, columns, structure);
  else fillPanel(el("p", "", "loading…"));
  if (!columns || !structure) askTimer = window.setTimeout(() => askColumns(owner), ASK_DELAY_MS);
}

/** Shows a table's columns beside the schema diagram, or a hint when `next` is null. */
export function showDiagramColumns(next: DiagramTableName | null): void {
  if (next && table && isSameDiagramTable(next, table)) return;
  table = next;
  refreshPanel();
}

/** Sets the foreign keys of the schema in view, for the columns panel to name those of several columns. */
export function setDiagramColumnKeys(keys: readonly ForeignKeyEntry[]): void {
  schemaKeys = keys;
}

function setPanelShown(shown: boolean): void {
  panel.hidden = !shown;
  const label = shown ? "Hide the columns" : "Show the columns";
  toggle.setAttribute("aria-label", label);
  toggle.title = label;
}

toggle.onclick = () => {
  const shown = panel.hidden !== false;
  writeStored(COLUMNS_KEY, shown ? null : "hidden");
  setPanelShown(shown);
  refreshPanel();
};
setPanelShown(readStored(COLUMNS_KEY) !== "hidden");
