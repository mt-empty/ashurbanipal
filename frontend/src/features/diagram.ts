import { api } from "../core/api.js";
import { $, el, qs } from "../core/dom.js";
import { scopeRef, scopeSettled, tableNameInView } from "../core/state.js";
import { readStored, writeStored } from "../core/storage.js";
import type { ForeignKeyEntry } from "../core/types.js";
import { fkTarget } from "../lib/column-key.js";
import { buildDiagramGraph, type DiagramGraph, type DiagramTableName } from "../lib/diagram-graph.js";
import { type DiagramReach, foreignKeysAround, isSameDiagramTable, parseDiagramReach } from "../lib/diagram-reach.js";
import { kindLabel, plural } from "../lib/format.js";
import { createPromiseCache } from "../lib/promise-cache.js";
import { scopeQuery } from "../lib/table-ref.js";
import { drawDiagram, isTableInView, newTabLink } from "./diagram-draw.js";
import { setFindableTables } from "./diagram-find-box.js";
import {
  focusMainDiagramTable,
  goToDiagramTable,
  selectedDiagramTable,
  setSelectableDiagram,
} from "./diagram-select.js";
import { setZoomedDiagram } from "./diagram-zoom.js";
import { listedTableKind, listedTableNames, tablesListed } from "./table-chips.js";

// ---- schema diagram dialog: a box per table and a line per foreign key.
// This module fetches the keys and fills the dialog, with the whole schema or
// what is around one table; diagram-draw.ts draws,
// diagram-select.ts picks tables out, diagram-find-box.ts searches, and
// diagram-zoom.ts zooms and pans. ----

const dialog = $<HTMLDialogElement>("diagram-dialog");
const find = $<HTMLInputElement>("diagram-find");
const reachChoice = $("diagram-reach");
const scroller = $("diagram-scroll");
const unlinkedList = $<HTMLDetailsElement>("diagram-unlinked");

// A preference about the viewer, like the theme: one choice for every mount and schema.
const REACH_KEY = "ashurbanipal_diagram_reach";

// Keyed by the request's scope; an error is never kept.
const cache = createPromiseCache<ForeignKeyEntry[]>();

export function clearForeignKeyCache(): void {
  cache.clear();
}

// An answer is drawn only for the latest open: names and links are read from the scope in view.
let diagramToken = 0;

// Also lets go of a closed diagram's elements, thousands in a large schema.
function clearDiagram(): void {
  setZoomedDiagram(null);
  setSelectableDiagram(null);
  unlinkedList.hidden = true;
  qs(unlinkedList, "ul").replaceChildren();
  scroller.replaceChildren();
}

function showMessage(text: string, retry?: () => void): void {
  clearDiagram();
  const box = el("div");
  box.id = "diagram-message";
  box.append(el("p", "", text));
  if (retry) {
    const again = el("button", "btn", "try again");
    again.type = "button";
    again.onclick = () => {
      // The button is about to go, and would take the focus with it.
      find.focus();
      retry();
    };
    box.append(again);
  }
  scroller.replaceChildren(box);
}

// The tables no line joins, folded into one line under the diagram. Not "no foreign
// keys": a partition's copy of a key, or a key to an unreadable table, isn't listed.
function fillUnlinked(names: readonly string[]): HTMLElement[] {
  unlinkedList.hidden = names.length === 0;
  unlinkedList.open = false;
  qs(unlinkedList, "summary").textContent = `${plural(names.length, "table", "tables")} not linked here`;
  const entries = names.map((table) => {
    const li = el("li");
    li.classList.toggle("current", isTableInView({ table }));
    li.append(el("span", "dg-name", table), newTabLink({ table }));
    return li;
  });
  qs(unlinkedList, "ul").replaceChildren(...entries);
  return entries;
}

interface SchemaKeys {
  graph: DiagramGraph;
  keys: readonly ForeignKeyEntry[];
}

const tableCount = ({ graph }: SchemaKeys): string =>
  plural(graph.tables.length + graph.unlinked.length, "table", "tables");

// What the open dialog draws from; null until the keys are in.
let schemaKeys: SchemaKeys | null = null;
// The table the diagram is drawn around, kept while the whole schema shows.
let centre: DiagramTableName | null = null;
let wholeShown = false;

const currentReach = (): DiagramReach => parseDiagramReach(qs<HTMLInputElement>(reachChoice, ":checked").value);

function renderWholeSchema(schema: SchemaKeys): void {
  const { graph, keys } = schema;
  const drawn = drawDiagram(graph, null);
  const unlinked = fillUnlinked(graph.unlinked);
  setZoomedDiagram(drawn);
  const restingNote = `${tableCount(schema)}, ${plural(keys.length, "foreign key", "foreign keys")}`;
  setSelectableDiagram({ graph, drawn, unlinked, restingNote, main: centre });
  // The table in view has an outline of its own.
  if (centre && !isTableInView(centre)) goToDiagramTable(centre);
}

function renderAroundCentre(schema: SchemaKeys, steps: number): void {
  if (!centre) {
    showMessage("Find a table to start from, or show the whole schema.");
    return;
  }
  const around = foreignKeysAround(schema.keys, centre, steps);
  if (around.length === 0) {
    showMessage(`${fkTarget(centre)} has no foreign keys to show. Find another table, or show the whole schema.`);
    return;
  }
  const graph = buildDiagramGraph([], around);
  const drawn = drawDiagram(graph, { table: centre, moveTo: moveCentre });
  unlinkedList.hidden = true;
  setZoomedDiagram(drawn);
  const restingNote = `${graph.tables.length} of ${tableCount(schema)}, around ${fkTarget(centre)}`;
  setSelectableDiagram({ graph, drawn, unlinked: [], restingNote, main: centre });
}

function renderDiagram(): void {
  if (!schemaKeys) return;
  const reach = currentReach();
  wholeShown = reach === "all";
  if (schemaKeys.keys.length === 0) showMessage("No foreign keys to show in this schema.");
  else if (reach === "all") renderWholeSchema(schemaKeys);
  else renderAroundCentre(schemaKeys, Number(reach));
}

function moveCentre(t: DiagramTableName): void {
  centre = t;
  renderDiagram();
  // The button that was pressed went with the old drawing.
  focusMainDiagramTable();
}

function goToFoundTable(t: DiagramTableName | null): void {
  if (currentReach() === "all") {
    goToDiagramTable(t);
    return;
  }
  if (!t || (centre && isSameDiagramTable(t, centre))) return;
  centre = t;
  renderDiagram();
}

reachChoice.onchange = () => {
  writeStored(REACH_KEY, currentReach());
  // A table picked out in the whole schema is the one to look around.
  if (wholeShown) centre = selectedDiagramTable() ?? centre;
  renderDiagram();
};

function loadDiagram(): void {
  const token = ++diagramToken;
  const isStale = () => token !== diagramToken || !dialog.open;
  const query = scopeQuery(scopeRef());
  showMessage("loading…");
  const loadKeys = () => api<{ foreign_keys: ForeignKeyEntry[] }>(`/foreign-keys${query}`).then((d) => d.foreign_keys);
  Promise.all([cache.get(query, loadKeys), tablesListed()])
    .then(([keys]) => {
      if (isStale()) return;
      // A view never takes part in a foreign key.
      const tables = listedTableNames().filter((name) => kindLabel(listedTableKind(name)) === "");
      const graph = buildDiagramGraph(tables, keys);
      schemaKeys = { graph, keys };
      // Read only now: with no table list yet, the page shows no table.
      const table = tableNameInView();
      centre = table === null ? null : { table };
      renderDiagram();
      setFindableTables([...graph.tables, ...graph.unlinked.map((table) => ({ table }))], goToFoundTable);
    })
    .catch((e) => {
      if (!isStale()) showMessage((e as Error).message, loadDiagram);
    });
}

/** Opens the schema diagram for the schema in view. */
function openSchemaDiagram(): void {
  if (!scopeSettled()) return;
  const { schema } = scopeRef();
  $("diagram-title").textContent = schema ? `diagram — ${schema}` : "diagram";
  find.value = "";
  schemaKeys = null;
  setFindableTables([], () => {});
  centre = null;
  const stored = parseDiagramReach(readStored(REACH_KEY));
  qs<HTMLInputElement>(reachChoice, `[value="${stored}"]`).checked = true;
  // Shown first: the opening zoom depends on the dialog's size.
  dialog.showModal();
  loadDiagram();
}

$("diagram-btn").onclick = openSchemaDiagram;
dialog.addEventListener("close", () => {
  schemaKeys = null;
  setFindableTables([], () => {});
  clearDiagram();
});
// A history step can change the scope the diagram was drawn for.
window.addEventListener("popstate", () => dialog.close());
