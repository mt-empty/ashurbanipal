import type { Column } from "../core/types.js";
import { pathClickClauses } from "../lib/filter-dsl.js";
import { rendersAsJson, warnBadJsonCell } from "../lib/format.js";
import { scanJson } from "../lib/json-doc.js";
import { type CompactTree, foldDoc, type LeafActions, renderJsonTree } from "../lib/json-tree.js";
import { copyButton, eqButton } from "./column-parts.js";
import { bindCompose, type Wrap } from "./filter-ui.js";
import { matchedPaths, numberFilterable } from "./json-path.js";

// ---- a JSON cell drawn as a tree ----

export interface JsonCellOptions {
  // The column's name in a filter.
  filterName: string;
  act: Wrap;
  compact?: CompactTree;
  // Draws only the first lines, without folds.
  lines?: number;
}

/** A cell's JSON as a tree, with the members the applied filter matched marked, or null to draw it as text. */
export function jsonCellTree(
  col: Column,
  raw: string,
  { filterName, act, compact, lines }: JsonCellOptions,
): HTMLElement | null {
  if (!rendersAsJson(col, raw)) return null;
  // One catch for scan and render, so either failing degrades to text instead of throwing out of a click handler.
  try {
    const doc = scanJson(raw);
    // Not JSON, or nested past the scan's depth cap.
    if (!doc) throw new SyntaxError("not JSON the tree can draw");
    return renderJsonTree(foldDoc(doc), {
      leafActions: leafActions(col, filterName, act),
      matched: matchedPaths(col, doc),
      compact,
      lines,
    });
  } catch (e) {
    warnBadJsonCell(col, e);
    return null;
  }
}

// The `=` and ⧉ on each leaf of a class json column's tree; only that class takes a path.
function leafActions(col: Column, filterName: string, act: Wrap): LeafActions | undefined {
  if (col.class !== "json") return undefined;
  return (path, value, scalar) => {
    // A lone top-level value filters from the field's own =, on the column's text.
    if (path.length === 0) return [];
    const acts: Node[] = [];
    const reads = scalar !== "number" || value === null || numberFilterable(value);
    const clauses = reads ? pathClickClauses(filterName, path, value, scalar === "number") : null;
    if (clauses !== null) {
      const eq = eqButton(value === null);
      bindCompose(eq, clauses, act);
      eq.title = clauses.eq;
      eq.setAttribute("aria-label", `filter by ${clauses.eq}`);
      acts.push(eq);
    }
    if (value !== null) acts.push(copyButton(value));
    return acts;
  };
}
