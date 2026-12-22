import { $, el } from "../core/dom.js";
import { tableNameInView } from "../core/state.js";
import { viewHref } from "../core/url.js";
import { fkTarget } from "../lib/column-key.js";
import type { DiagramGraph, DiagramTable, DiagramTableName } from "../lib/diagram-graph.js";
import { type DiagramBoxSize, type DiagramLayout, layOutDiagram } from "../lib/diagram-layout.js";
import { isSameDiagramTable } from "../lib/diagram-reach.js";
import { foreignKeyPaths } from "../lib/diagram-route.js";

// ---- schema diagram: draws the graph. Boxes are HTML, so each has a real
// button and link; the lines between them are one SVG underneath. ----

/** A drawn schema diagram: `stage` holds it at full size, `frame` around it takes the zoomed size. */
export interface DrawnDiagram {
  frame: HTMLElement;
  stage: HTMLElement;
  layout: DiagramLayout;
  // In the order of the graph's tables and foreignKeys.
  tables: HTMLElement[];
  links: SVGGElement[];
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attrs)) e.setAttribute(name, String(value));
  return e;
}

interface MeasuredBox extends DiagramBoxSize {
  // The middle of each column's row, from the top of the box.
  rows: number[];
}

function measureBox(table: HTMLElement): MeasuredBox {
  const box = table.getBoundingClientRect();
  const rows = [...table.querySelectorAll(".dg-column")].map((c) => {
    const row = c.getBoundingClientRect();
    return (row.top + row.bottom) / 2 - box.top;
  });
  return { width: Math.ceil(box.width), height: box.height, rows };
}

/** The link that opens a diagram table's rows in a new tab. */
export function newTabLink(t: DiagramTableName): HTMLAnchorElement {
  const a = el("a", "dg-open", "↗");
  a.href = viewHref({ kind: "table", table: t.table }, t.schema);
  a.target = "_blank";
  a.rel = "noopener";
  a.title = "open in a new tab";
  a.setAttribute("aria-label", `open ${fkTarget(t)} in a new tab`);
  return a;
}

/** Whether a diagram table is the one the page shows. */
export const isTableInView = (t: DiagramTableName): boolean => t.schema === undefined && t.table === tableNameInView();

/** What a schema diagram is drawn around. `moveTo` redraws it around another table; without it no box has a target icon. */
export interface DiagramCentre {
  table: DiagramTableName;
  moveTo?: (t: DiagramTableName) => void;
}

function centreButton(t: DiagramTableName, moveTo: (t: DiagramTableName) => void): HTMLButtonElement {
  const b = el("button", "dg-centre");
  b.type = "button";
  b.title = "show what is around this table";
  b.setAttribute("aria-label", `show what is around ${fkTarget(t)}`);
  const icon = svgEl("svg", { width: 14, height: 14, viewBox: "0 0 14 14", "aria-hidden": "true" });
  icon.append(svgEl("circle", { cx: 7, cy: 7, r: 3.6 }), svgEl("path", { d: "M7 1v4M7 9v4M1 7h4M9 7h4" }));
  b.append(icon);
  b.onclick = () => moveTo(t);
  return b;
}

function drawTable(t: DiagramTable, centre: DiagramCentre | null): HTMLElement {
  const div = el("div", "dg-table");
  div.classList.toggle("outside", t.schema !== undefined);
  const isCentre = centre !== null && isSameDiagramTable(t, centre.table);
  div.classList.toggle("current", centre ? isCentre : isTableInView(t));
  const name = el("button", "dg-name", fkTarget(t));
  name.type = "button";
  name.tabIndex = -1;
  name.setAttribute("aria-pressed", "false");
  const open = newTabLink(t);
  open.tabIndex = -1;
  const head = el("div", "dg-head");
  head.append(name);
  // Only some of the links of a table in another schema are known here.
  if (centre?.moveTo && !isCentre && t.schema === undefined) {
    const move = centreButton(t, centre.moveTo);
    move.tabIndex = -1;
    head.append(move);
  }
  head.append(open);
  div.append(head, ...t.columns.map((c) => el("div", "dg-column", c)));
  return div;
}

// A head per line colour, as Safari has no context-stroke to take the colour from the line.
function drawArrowHeads(): SVGDefsElement {
  const defs = svgEl("defs");
  for (const id of ["dg-arrow", "dg-arrow-picked", "dg-arrow-faded"]) {
    const marker = svgEl("marker", {
      id,
      viewBox: "0 0 8 8",
      refX: 8,
      refY: 4,
      markerWidth: 8,
      markerHeight: 8,
      markerUnits: "userSpaceOnUse",
      orient: "auto",
    });
    marker.append(svgEl("path", { d: "M0 0.5L8 4L0 7.5z" }));
    defs.append(marker);
  }
  return defs;
}

// The whole schema's graph is drawn again each time the slider or a route goes back
// to it, and laying out thousands of tables takes most of a second.
const layouts = new WeakMap<DiagramGraph, { sizes: string; layout: DiagramLayout }>();

function layOutMeasured(graph: DiagramGraph, measured: readonly MeasuredBox[]): DiagramLayout {
  const sizes = JSON.stringify(measured);
  const known = layouts.get(graph);
  if (known?.sizes === sizes) return known.layout;
  const middle = (table: number, rows: readonly number[]): number => {
    const heights = rows.map((r) => measured[table].rows[r]);
    return (Math.min(...heights) + Math.max(...heights)) / 2;
  };
  const layout = layOutDiagram(
    measured,
    graph.foreignKeys.map((k) => ({
      from: k.from,
      to: k.to,
      fromY: middle(k.from, k.fromRows),
      toY: middle(k.to, k.toRows),
    })),
  );
  layouts.set(graph, { sizes, layout });
  return layout;
}

/** Lays out and draws a schema diagram's graph, in the open dialog: the layout needs the size of each box on the page. */
export function drawDiagram(graph: DiagramGraph, centre: DiagramCentre | null): DrawnDiagram {
  const tables = graph.tables.map((t) => drawTable(t, centre));
  const svg = svgEl("svg", { "aria-hidden": "true" });
  const stage = el("div", "dg-stage");
  stage.append(svg, ...tables);
  const frame = el("div", "dg-frame");
  frame.append(stage);
  $("diagram-scroll").replaceChildren(frame);

  const measured = tables.map(measureBox);
  const layout = layOutMeasured(graph, measured);
  const { width, height, boxes, routes } = layout;

  const size = { width: `${width}px`, height: `${height}px` };
  Object.assign(stage.style, size);
  Object.assign(svg.style, size);
  tables.forEach((t, i) => {
    const { x, y, width } = boxes[i];
    Object.assign(t.style, { left: `${x}px`, top: `${y}px`, width: `${width}px` });
  });
  const links = graph.foreignKeys.map((k, i) => {
    const heights = (table: number, rows: readonly number[]): number[] =>
      rows.map((r) => boxes[table].y + measured[table].rows[r]);
    const { line, brackets } = foreignKeyPaths(
      routes[i],
      k.from === k.to,
      heights(k.from, k.fromRows),
      heights(k.to, k.toRows),
    );
    const g = svgEl("g", { class: "dg-link" });
    // The wide path is invisible: it makes a thin line easy to point at.
    g.append(svgEl("path", { class: "dg-link-hit", d: line }), svgEl("path", { class: "dg-line", d: line }));
    if (brackets) g.append(svgEl("path", { d: brackets }));
    return g;
  });
  svg.append(drawArrowHeads(), ...links);
  return { frame, stage, layout, tables, links };
}
