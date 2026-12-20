import type { DiagramPoint } from "./diagram-layout.js";

// How far a table's link to itself reaches out from the box; less than the
// layout's margin and level gap, so it meets no other box.
const LOOP_REACH = 22;
// How far a bracket over a key's columns stands out from the box.
const BRACKET = 7;

const at = (p: DiagramPoint): string => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`;

function linkPath(route: readonly DiagramPoint[], isLoop: boolean, loopReach = LOOP_REACH): string {
  const [start, end] = route;
  if (isLoop) {
    const x = Math.max(start.x, end.x) + loopReach;
    // Both ends can be the same row, where a plain curve would fold onto itself.
    const spread = start.y === end.y ? 6 : 0;
    return `M${at({ x: start.x, y: start.y - spread })}C${at({ x, y: start.y - spread * 2 })} ${at({ x, y: end.y + spread * 2 })} ${at({ x: end.x, y: end.y + spread })}`;
  }
  let d = `M${at(start)}`;
  for (let i = 1; i < route.length; i++) {
    const [a, b] = [route[i - 1], route[i]];
    if (i % 2 === 0) {
      d += `L${at(b)}`;
      continue;
    }
    const mid = (a.x + b.x) / 2;
    d += `C${at({ x: mid, y: a.y })} ${at({ x: mid, y: b.y })} ${at(b)}`;
  }
  return d;
}

// A bar beside the box with a tick at each of the key's rows.
function bracketPath(x: number, out: number, rows: readonly number[]): string {
  const bar = `M${at({ x: x + out, y: Math.min(...rows) })}V${Math.max(...rows).toFixed(1)}`;
  return rows.map((y) => `M${at({ x, y })}h${out}`).join("") + bar;
}

/**
 * A foreign key's SVG path data: its line, and the brackets over the columns at
 * each end of a key of several columns ("" otherwise). `fromRows` and `toRows`
 * are the heights of those columns' rows in the diagram.
 */
export function foreignKeyPaths(
  route: readonly DiagramPoint[],
  isLoop: boolean,
  fromRows: readonly number[],
  toRows: readonly number[],
): { line: string; brackets: string } {
  if (fromRows.length < 2) return { line: linkPath(route, isLoop), brackets: "" };
  const last = route.length - 1;
  const side = (end: number, next: number): number => (isLoop || route[next].x > route[end].x ? BRACKET : -BRACKET);
  // A loop has both brackets on one side, so the referenced columns' stands outside the other.
  const [fromOut, toOut] = [side(0, 1), isLoop ? 2 * BRACKET : side(last, last - 1)];
  const inset = route.map((p, i) => (i === 0 ? { ...p, x: p.x + fromOut } : i === last ? { ...p, x: p.x + toOut } : p));
  return {
    line: linkPath(inset, isLoop, LOOP_REACH - BRACKET),
    brackets: bracketPath(route[0].x, fromOut, fromRows) + bracketPath(route[last].x, toOut, toRows),
  };
}
