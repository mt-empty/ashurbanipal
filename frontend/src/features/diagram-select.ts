import { $ } from "../core/dom.js";
import type { ForeignKeyEntry } from "../core/types.js";
import { fkTarget } from "../lib/column-key.js";
import { boxTowardsArrow } from "../lib/diagram-find.js";
import type { DiagramForeignKey, DiagramGraph, DiagramTableName } from "../lib/diagram-graph.js";
import { countTableLinks, isSameDiagramTable } from "../lib/diagram-reach.js";
import { plural } from "../lib/format.js";
import { showDiagramColumns } from "./diagram-columns.js";
import type { DrawnDiagram } from "./diagram-draw.js";
import { centreDiagramOn, showFoundDiagramBox } from "./diagram-zoom.js";

// ---- schema diagram: picking a table or a line out, by click or by
// keyboard, or a table by the find box. A picked table keeps its neighbours and their lines
// bright and fades the rest. The boxes are one Tab stop; arrow keys move
// between them. ----

const scroller = $("diagram-scroll");
const note = $<HTMLOutputElement>("diagram-note");
const unlinkedList = $<HTMLDetailsElement>("diagram-unlinked");

interface ShownDiagram {
  graph: DiagramGraph;
  // All the schema's keys, of which the graph may hold only some.
  schemaKeys: readonly ForeignKeyEntry[];
  drawn: DrawnDiagram;
  // The folded tables' entries, in the order of graph.unlinked.
  unlinked: HTMLElement[];
  restingNote: string;
}

let shown: ShownDiagram | null = null;
// The table the page shows, or the one the diagram is drawn around.
let main: DiagramTableName | null = null;
let picked: DiagramTableName | null = null;
// The picked table's box, or its entry in the folded list.
let selected: HTMLElement | null = null;
// What the note says while the pointer is on no line.
let selectionNote = "";

// The panel beside the diagram has the picked table's columns, or else the main table's.
function setPicked(t: DiagramTableName | null): void {
  picked = t;
  showDiagramColumns(t ?? main);
}

const buttonOf = (table: HTMLElement): HTMLButtonElement => table.querySelector(".dg-name") as HTMLButtonElement;

function showNote(text: string): void {
  note.textContent = text;
  // The line it has may be too short.
  note.title = text;
}

function setSelectionNote(text: string): void {
  selectionNote = text;
  showNote(text);
}

function foreignKeyText(graph: DiagramGraph, k: DiagramForeignKey): string {
  const end = (table: number, columns: string[]): string => `${fkTarget(graph.tables[table])}(${columns.join(", ")})`;
  const from = k.columns.map((c) => c.from);
  const to = k.columns.map((c) => c.to);
  return `${end(k.from, from)} → ${end(k.to, to)} · ${k.constraint}`;
}

// "payments: references 3 tables, referenced by 1 table · 2 not shown"
function tableLinksText(t: DiagramTableName, graph: DiagramGraph, schemaKeys: readonly ForeignKeyEntry[]): string {
  const { references, referencedBy, hidden, toItself } = countTableLinks(schemaKeys, t, graph.tables);
  const parts: string[] = [];
  if (references) parts.push(`references ${plural(references, "table", "tables")}`);
  if (referencedBy) parts.push(`referenced by ${plural(referencedBy, "table", "tables")}`);
  if (toItself) parts.push("references itself");
  // A key between two tables outside the schema is not in the list.
  const known = t.schema === undefined ? "" : " in this schema";
  return `${fkTarget(t)}: ${parts.join(", ")}${known}${hidden ? ` · ${hidden} not shown` : ""}`;
}

function unmarkSelection(): void {
  if (!shown) return;
  const { stage } = shown.drawn;
  stage.classList.remove("picking");
  for (const e of stage.querySelectorAll(".picked")) e.classList.remove("picked");
  selected?.classList.remove("selected");
  selected?.querySelector("button.dg-name")?.setAttribute("aria-pressed", "false");
  selected = null;
  setSelectionNote(shown.restingNote);
}

function clearSelection(): void {
  unmarkSelection();
  setPicked(null);
}

function pickOut(keys: readonly number[]): void {
  if (!shown) return;
  const { stage, tables, links } = shown.drawn;
  stage.classList.add("picking");
  for (const i of keys) {
    const k = shown.graph.foreignKeys[i];
    for (const e of [links[i], tables[k.from], tables[k.to]]) e.classList.add("picked");
  }
}

function selectTable(index: number): void {
  if (!shown) return;
  unmarkSelection();
  const { graph, schemaKeys, drawn } = shown;
  const keys = graph.foreignKeys.flatMap((k, i) => (k.from === index || k.to === index ? [i] : []));
  pickOut(keys);
  selected = drawn.tables[index];
  selected.classList.add("selected");
  buttonOf(selected).setAttribute("aria-pressed", "true");
  setTabStop(index);
  setSelectionNote(tableLinksText(graph.tables[index], graph, schemaKeys));
  setPicked(graph.tables[index]);
}

function selectForeignKey(index: number): void {
  if (!shown) return;
  clearSelection();
  pickOut([index]);
  setSelectionNote(foreignKeyText(shown.graph, shown.graph.foreignKeys[index]));
}

// One box and its link are in the Tab order; arrow keys move which one.
function setTabStop(index: number): void {
  if (!shown) return;
  const { stage, tables } = shown.drawn;
  for (const e of stage.querySelectorAll<HTMLElement>('[tabindex="0"]')) e.tabIndex = -1;
  for (const e of tables[index].querySelectorAll<HTMLElement>(".dg-name, .dg-open, .dg-centre")) e.tabIndex = 0;
}

/** Selects a table of the schema diagram and scrolls to it. A folded table's entry is scrolled to in its list. */
export function goToDiagramTable(t: DiagramTableName | null): void {
  const index = t && shown ? shown.graph.tables.findIndex((other) => isSameDiagramTable(other, t)) : -1;
  if (shown && index >= 0) {
    selectTable(index);
    showFoundDiagramBox(shown.drawn.layout.boxes[index]);
    return;
  }
  unmarkSelection();
  const entry = t && t.schema === undefined ? shown?.unlinked[shown.graph.unlinked.indexOf(t.table)] : undefined;
  if (t && entry) {
    unlinkedList.open = true;
    selected = entry;
    entry.classList.add("selected");
    entry.scrollIntoView({ block: "nearest" });
    setSelectionNote(`${t.table}: not linked here`);
  }
  // A schema with no foreign keys has no diagram, but its tables still have columns to show.
  setPicked(entry || !shown ? t : null);
}

/** Says something about the diagram that is drawn, until a table or a line is picked. */
export const noteOnDiagram = setSelectionNote;

/** Whether the drawn schema diagram has a box for a table. */
export const isDiagramTableDrawn = (t: DiagramTableName): boolean =>
  shown?.graph.tables.some((other) => isSameDiagramTable(other, t)) ?? false;

/** The picked table of the schema diagram, one of the folded list included, or null when none is. */
export const pickedDiagramTable = (): DiagramTableName | null => picked;

/** Sets the table the schema diagram is about: the one in view, or the one it is drawn around. Nothing stays picked. */
export function setMainDiagramTable(t: DiagramTableName | null): void {
  main = t;
  setPicked(null);
}

// ---- the drawing ----

const linkUnder = (target: EventTarget | null): number =>
  shown?.drawn.links.indexOf((target as Element).closest(".dg-link") as SVGGElement) ?? -1;

scroller.addEventListener("click", (e) => {
  if (!shown) return;
  const target = e.target as Element;
  if (target.closest(".dg-open, .dg-centre")) return;
  const table = shown.drawn.tables.indexOf(target.closest(".dg-table") as HTMLElement);
  const link = linkUnder(target);
  if (table >= 0 && shown.drawn.tables[table] !== selected) selectTable(table);
  else if (link >= 0) selectForeignKey(link);
  else clearSelection();
});

// Pointing at a line names its key.
scroller.onpointerover = (e) => {
  const link = linkUnder(e.target);
  if (!shown || link < 0) return;
  shown.drawn.links[link].classList.add("pointed");
  showNote(foreignKeyText(shown.graph, shown.graph.foreignKeys[link]));
};
scroller.onpointerout = (e) => {
  const link = linkUnder(e.target);
  if (!shown || link < 0) return;
  shown.drawn.links[link].classList.remove("pointed");
  showNote(selectionNote);
};

scroller.onkeydown = (e) => {
  if (!shown || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  const at = shown.drawn.tables.indexOf((e.target as Element).closest(".dg-table") as HTMLElement);
  if (at < 0 || !e.key.startsWith("Arrow")) return;
  // Also at the edge of the diagram, where the key would scroll the box out of view.
  e.preventDefault();
  const to = boxTowardsArrow(shown.drawn.layout.boxes, at, e.key);
  if (to < 0) return;
  setTabStop(to);
  buttonOf(shown.drawn.tables[to]).focus();
};

/** Takes a newly drawn schema diagram, or null while there is none, with nothing picked in it. The columns panel keeps its table while there is none. */
export function setSelectableDiagram(next: ShownDiagram | null): void {
  shown = next;
  selected = picked = null;
  setSelectionNote(next?.restingNote ?? "");
  if (!next) return;
  setPicked(null);
  const about = main;
  const at = about ? next.graph.tables.findIndex((t) => isSameDiagramTable(t, about)) : -1;
  setTabStop(Math.max(0, at));
  if (at >= 0) centreDiagramOn(next.drawn.layout.boxes[at]);
}

/** Moves the focus to the diagram's main table, when it has a box. */
export function focusMainDiagramTable(): void {
  scroller.querySelector<HTMLElement>('.dg-name[tabindex="0"]')?.focus();
}
