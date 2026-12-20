import { $, isComposing } from "../core/dom.js";
import { findDiagramTables } from "../lib/diagram-find.js";
import type { DiagramTableName } from "../lib/diagram-graph.js";
import { stepIndex } from "../lib/list-keys.js";

// ---- schema diagram: the find box. Typing goes to the first match, Enter to
// the next. What "going to" a table means is diagram.ts's to say. ----

const find = $<HTMLInputElement>("diagram-find");
const findCount = $("diagram-find-count");

let findable: readonly DiagramTableName[] = [];
// Null when the text is empty or matches nothing.
let goTo: (t: DiagramTableName | null) => void = () => {};
let matches: number[] = [];
let matchAt = 0;

function goToMatch(at: number): void {
  matchAt = at;
  findCount.textContent =
    find.value.trim() === "" ? "" : matches.length ? `${at + 1} of ${matches.length}` : "no match";
  goTo(findable[matches[at]] ?? null);
}

function searchDiagram(): void {
  matches = findDiagramTables(findable, find.value);
  goToMatch(0);
}

find.oninput = searchDiagram;
find.onkeydown = (e) => {
  if (e.key !== "Enter" || isComposing(e)) return;
  e.preventDefault();
  if (matches.length) goToMatch(stepIndex(matchAt, matches.length, e.shiftKey ? -1 : 1));
};

/** Sets the tables the schema diagram's find box searches. Text typed while they were loading is searched now. */
export function setFindableTables(
  tables: readonly DiagramTableName[],
  onFound: (t: DiagramTableName | null) => void,
): void {
  findable = tables;
  goTo = onFound;
  matches = [];
  findCount.textContent = "";
  if (find.value.trim() !== "") searchDiagram();
}
