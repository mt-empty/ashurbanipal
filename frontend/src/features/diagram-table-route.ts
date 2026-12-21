import { $ } from "../core/dom.js";
import type { ForeignKeyEntry } from "../core/types.js";
import { fkTarget } from "../lib/column-key.js";
import type { DiagramTableName } from "../lib/diagram-graph.js";
import { findTableRoutes, foreignKeysAlong, isSameDiagramTable, type TableRoutes } from "../lib/diagram-reach.js";
import { plural } from "../lib/format.js";
import { stepIndex } from "../lib/list-keys.js";
import { createDiagramFindBox } from "./diagram-find-box.js";

// ---- schema diagram: the route between two tables. "route to…" opens a box
// for the other table; the diagram then shows only the tables on the way.
// diagram.ts draws it, and closes it whenever it draws anything else. ----

const openButton = $<HTMLButtonElement>("diagram-route-btn");
const bar = $("diagram-route");
const fromLabel = $("diagram-route-from");
const input = $<HTMLInputElement>("diagram-route-to");
const stepper = $("diagram-route-stepper");
const stepText = $("diagram-route-at");

/** What the route needs from the diagram it is shown in. */
export interface TableRouteHost {
  // The table to start from, or null when none is picked.
  start: () => DiagramTableName | null;
  keys: () => readonly ForeignKeyEntry[];
  drawRoute: (keys: readonly ForeignKeyEntry[], from: DiagramTableName, to: DiagramTableName, note: string) => void;
  // In place of the diagram, and beside it.
  showMessage: (text: string) => void;
  showNote: (text: string) => void;
  // Draws what showed before the route, with `from` picked out.
  restore: (from: DiagramTableName) => void;
}

let host: TableRouteHost | null = null;
let from: DiagramTableName | null = null;
let to: DiagramTableName | null = null;
let routes: TableRoutes | null = null;
let routeAt = 0;

function showRoute(at: number): void {
  if (!host || !from || !to || !routes) return;
  routeAt = at;
  stepper.hidden = routes.count < 2;
  stepText.textContent = `route ${at + 1} of ${routes.count}`;
  const tables = routes.tablesAt(at);
  const note = `${plural(routes.steps, "step", "steps")}: ${tables.map(fkTarget).join(" – ")}`;
  host.drawRoute(foreignKeysAlong(host.keys(), tables), from, to, note);
}

const box = createDiagramFindBox(input, $("diagram-route-count"), (t) => {
  if (!host || !from) return;
  const wasShown = to !== null;
  to = t;
  stepper.hidden = true;
  if (!t) {
    if (wasShown) host.restore(from);
    return;
  }
  routes = findTableRoutes(host.keys(), from, t);
  if (routes) showRoute(0);
  else if (isSameDiagramTable(from, t)) host.showMessage("The route starts at this table. Find another one.");
  else host.showMessage(`No foreign keys lead from ${fkTarget(from)} to ${fkTarget(t)}.`);
});

/** Puts the route's controls away, leaving what is drawn as it is. Says whether that is a route. */
export function closeTableRoute(): boolean {
  const wasShown = to !== null;
  from = to = routes = null;
  bar.hidden = true;
  stepper.hidden = true;
  openButton.hidden = false;
  box.clear();
  return wasShown;
}

/** The table the open route starts at, or null when none is open. */
export const tableRouteStart = (): DiagramTableName | null => from;

/** Sets the diagram that routes are shown in and the tables they can lead to; null takes the button away. */
export function setTableRouteHost(next: TableRouteHost | null, tables: readonly DiagramTableName[]): void {
  closeTableRoute();
  host = next;
  openButton.disabled = next === null;
  box.setTables(tables);
}

openButton.onclick = () => {
  from = host?.start() ?? null;
  if (!from) {
    host?.showNote("Click the table the route starts at, then press “route to…”.");
    return;
  }
  fromLabel.textContent = `route from ${fkTarget(from)} to`;
  openButton.hidden = true;
  bar.hidden = false;
  input.focus();
};

const stepRoute = (by: 1 | -1): void => {
  if (routes) showRoute(stepIndex(routeAt, routes.count, by));
};
$("diagram-route-prev").onclick = () => stepRoute(-1);
$("diagram-route-next").onclick = () => stepRoute(1);
$("diagram-route-close").onclick = () => {
  const start = from;
  if (closeTableRoute() && start) host?.restore(start);
  openButton.focus();
};
