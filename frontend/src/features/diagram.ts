import { api } from "../core/api.js";
import { $, el, qs } from "../core/dom.js";
import { scopeRef, scopeSettled, tableNameInView } from "../core/state.js";
import { readStored, writeStored } from "../core/storage.js";
import type { ForeignKeyEntry } from "../core/types.js";
import { fkTarget } from "../lib/column-key.js";
import { buildDiagramGraph, type DiagramGraph, type DiagramTableName } from "../lib/diagram-graph.js";
import {
  DIAGRAM_REACHES,
  type DiagramReach,
  foreignKeysAround,
  isSameDiagramTable,
  parseDiagramReach,
} from "../lib/diagram-reach.js";
import { kindLabel, plural } from "../lib/format.js";
import { createPromiseCache } from "../lib/promise-cache.js";
import { scopeQuery } from "../lib/table-ref.js";
import { clearDiagramColumns, showDiagramColumns } from "./diagram-columns.js";
import { drawDiagram, isTableInView, newTabLink } from "./diagram-draw.js";
import { createDiagramFindBox } from "./diagram-find-box.js";
import {
  focusMainDiagramTable,
  goToDiagramTable,
  isDiagramTableDrawn,
  noteOnDiagram,
  selectedDiagramTable,
  selectedFoldedTable,
  setSelectableDiagram,
} from "./diagram-select.js";
import { closeTableRoute, setTableRouteHost, type TableRouteHost, tableRouteStart } from "./diagram-table-route.js";
import { setZoomedDiagram } from "./diagram-zoom.js";
import { listedTableKind, listedTableNames, tablesListed } from "./table-chips.js";

// ---- schema diagram dialog: a box per table and a line per foreign key.
// This module fetches the keys and fills the dialog, with the whole schema or
// what is around one table; diagram-draw.ts draws,
// diagram-select.ts picks tables out, diagram-find-box.ts searches,
// diagram-table-route.ts leads from one table to another, diagram-columns.ts
// lists a table's columns, and diagram-zoom.ts zooms and pans. ----

const dialog = $<HTMLDialogElement>("diagram-dialog");
const find = $<HTMLInputElement>("diagram-find");
const reachSlider = $<HTMLInputElement>("diagram-reach");
const reachText = $("diagram-reach-text");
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

function showMessage(text: string, action?: HTMLElement): void {
  clearDiagram();
  const box = el("div");
  box.id = "diagram-message";
  box.append(el("p", "", text));
  if (action) box.append(action);
  scroller.replaceChildren(box);
}

function retryButton(retry: () => void): HTMLButtonElement {
  const again = el("button", "btn", "try again");
  again.type = "button";
  again.onclick = () => {
    // The button is about to go, and would take the focus with it.
    find.focus();
    retry();
  };
  return again;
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

const countTables = ({ graph }: SchemaKeys): number => graph.tables.length + graph.unlinked.length;
const tableCount = (schema: SchemaKeys): string => plural(countTables(schema), "table", "tables");

// What the open dialog draws from; null until the keys are in.
let schemaKeys: SchemaKeys | null = null;
// The table the diagram is drawn around, kept while the whole schema shows.
let centre: DiagramTableName | null = null;
let wholeShown = false;

const currentReach = (): DiagramReach => DIAGRAM_REACHES[reachSlider.valueAsNumber];

// "2 steps · 9 tables"; with no count while no table is drawn.
function showReach(drawnTables?: number): void {
  const reach = currentReach();
  const stop = reach === "all" ? "whole schema" : plural(reach, "step", "steps");
  const text = drawnTables === undefined ? stop : `${stop} · ${plural(drawnTables, "table", "tables")}`;
  reachText.textContent = text;
  reachSlider.setAttribute("aria-valuetext", text);
}

function chooseReach(reach: DiagramReach): void {
  reachSlider.valueAsNumber = DIAGRAM_REACHES.indexOf(reach);
  showReach();
}

function renderWholeSchema(schema: SchemaKeys, reason: string): void {
  const { graph, keys } = schema;
  const drawn = drawDiagram(graph, null);
  const unlinked = fillUnlinked(graph.unlinked);
  setZoomedDiagram(drawn);
  showReach(countTables(schema));
  const restingNote = `${reason}${tableCount(schema)}, ${plural(keys.length, "foreign key", "foreign keys")}`;
  setSelectableDiagram({ graph, schemaKeys: keys, drawn, unlinked, restingNote, main: centre });
  // The table in view has an outline of its own.
  if (centre && !isTableInView(centre)) goToDiagramTable(centre);
}

function renderAroundCentre(schema: SchemaKeys, steps: number): void {
  if (!centre) {
    showMessage("Find a table to start from, or show the whole schema.");
    return;
  }
  if (centre.schema !== undefined) {
    const open = newTabLink(centre);
    open.className = "btn";
    open.textContent = `open ${fkTarget(centre)} ↗`;
    showMessage(`${fkTarget(centre)} is in another schema. Open it to see everything it is linked to.`, open);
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
  showReach(graph.tables.length);
  const restingNote = `${graph.tables.length} of ${tableCount(schema)}, around ${fkTarget(centre)}`;
  setSelectableDiagram({ graph, schemaKeys: schema.keys, drawn, unlinked: [], restingNote, main: centre });
}

// What the slider asks for. `wholeReason` says why the whole schema shows when nobody asked for it.
function renderReach(wholeReason = ""): void {
  if (!schemaKeys) return;
  const reach = currentReach();
  wholeShown = reach === "all";
  showDiagramColumns(centre, schemaKeys.keys);
  showReach();
  if (schemaKeys.keys.length === 0) showMessage("No foreign keys to show in this schema.");
  else if (reach === "all") renderWholeSchema(schemaKeys, wholeReason);
  else renderAroundCentre(schemaKeys, reach);
}

function renderDiagram(wholeReason = ""): void {
  closeTableRoute();
  renderReach(wholeReason);
}

const tableRouteHost: TableRouteHost = {
  start: () => selectedDiagramTable() ?? selectedFoldedTable() ?? centre,
  keys: () => schemaKeys?.keys ?? [],
  drawRoute: (keys, from, to, restingNote) => {
    if (!schemaKeys) return;
    const graph = buildDiagramGraph([], keys);
    // At "whole schema", moving there would draw everything, not what is around the table.
    const moveTo = currentReach() === "all" ? undefined : moveCentre;
    const drawn = drawDiagram(graph, { table: from, moveTo });
    drawn.tables[graph.tables.findIndex((t) => isSameDiagramTable(t, to))].classList.add("current");
    unlinkedList.hidden = true;
    setZoomedDiagram(drawn);
    reachText.textContent = `route · ${plural(graph.tables.length, "table", "tables")}`;
    setSelectableDiagram({ graph, schemaKeys: schemaKeys.keys, drawn, unlinked: [], restingNote, main: from });
  },
  showMessage: (text) => {
    showMessage(text);
    showReach();
  },
  showNote: noteOnDiagram,
  restore: (from) => {
    renderReach();
    if (!centre || !isSameDiagramTable(from, centre)) goToDiagramTable(from);
  },
};

function moveCentre(t: DiagramTableName): void {
  centre = t;
  renderDiagram();
  // The button that was pressed went with the old drawing.
  focusMainDiagramTable();
}

function goToFoundTable(t: DiagramTableName | null): void {
  if (closeTableRoute()) renderReach();
  if (currentReach() === "all") {
    goToDiagramTable(t);
    // With no keys nothing is drawn, so nothing there can be selected.
    if (schemaKeys?.keys.length === 0) showDiagramColumns(t ?? centre, []);
    return;
  }
  if (!t || (centre && isSameDiagramTable(t, centre))) {
    goToDiagramTable(null);
    return;
  }
  if (t.schema !== undefined && isDiagramTableDrawn(t)) {
    goToDiagramTable(t);
    return;
  }
  centre = t;
  renderDiagram();
}

const findBox = createDiagramFindBox(find, $("diagram-find-count"), goToFoundTable);

// A table with no keys has nothing around it, so the diagram opens on the whole
// schema. The stored choice stays as it is.
function renderOpening({ keys }: SchemaKeys): void {
  const isLinked = centre !== null && foreignKeysAround(keys, centre, 1).length > 0;
  if (currentReach() === "all" || isLinked || keys.length === 0) {
    renderDiagram();
    return;
  }
  chooseReach("all");
  renderDiagram(centre ? `${fkTarget(centre)} has no foreign keys to show, so this is the whole schema: ` : "");
}

reachSlider.oninput = () => {
  writeStored(REACH_KEY, String(currentReach()));
  // A table picked out in the whole schema, or a route from it, is the one to look around.
  if (wholeShown) centre = selectedDiagramTable() ?? tableRouteStart() ?? centre;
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
      renderOpening(schemaKeys);
      const names = [...graph.tables, ...graph.unlinked.map((table) => ({ table }))];
      setTableRouteHost(keys.length ? tableRouteHost : null, names);
      findBox.setTables(names);
    })
    .catch((e) => {
      if (!isStale()) showMessage((e as Error).message, retryButton(loadDiagram));
    });
}

/** Opens the schema diagram for the schema in view. */
function openSchemaDiagram(): void {
  if (!scopeSettled()) return;
  const { schema } = scopeRef();
  $("diagram-title").textContent = schema ? `diagram — ${schema}` : "diagram";
  schemaKeys = null;
  findBox.clear();
  clearDiagramColumns();
  centre = null;
  chooseReach(parseDiagramReach(readStored(REACH_KEY)));
  // Shown first: the opening zoom depends on the dialog's size.
  dialog.showModal();
  loadDiagram();
}

$("diagram-btn").onclick = openSchemaDiagram;
dialog.addEventListener("close", () => {
  schemaKeys = null;
  findBox.setTables([]);
  setTableRouteHost(null, []);
  clearDiagramColumns();
  clearDiagram();
});
// A history step can change the scope the diagram was drawn for.
window.addEventListener("popstate", () => dialog.close());
