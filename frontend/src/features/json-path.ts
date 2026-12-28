import { ApiError } from "../core/api.js";
import { getAppliedFilterAst, lastRowsForView } from "../core/state.js";
import type {
  Column,
  FilterCondition,
  FilterItem,
  FilterLiteral,
  FilterOp,
  PathStep,
  ViewData,
} from "../core/types.js";
import { columnText, filterLeaves, isFilterGroup, pathText } from "../lib/filter-dsl.js";
import { compareText, type Doc, type DocNode, nodeAt, scanJson, spanAt, valuesAt } from "../lib/json-doc.js";
import { conditionColumn, conditionNames, filterColumn } from "./join-view.js";

// ---- JSON path filters: what the page says and marks around a
// condition with a `path`. Everything here reads the rows already loaded; none
// of it asks the server. ----

// Parsed JSON cells per payload and column. A page holds at most 100 rows.
const docCache = new WeakMap<ViewData, Map<string, Doc[]>>();

export function docsOf(data: ViewData, col: Column): Doc[] {
  let byColumn = docCache.get(data);
  if (!byColumn) {
    byColumn = new Map();
    docCache.set(data, byColumn);
  }
  let docs = byColumn.get(col.name);
  if (!docs) {
    docs = [];
    for (const row of data.rows) {
      const raw = row[col.name];
      const doc = raw == null ? null : scanJson(raw);
      if (doc) docs.push(doc);
    }
    byColumn.set(col.name, docs);
  }
  return docs;
}

function filterName(c: FilterCondition): string {
  const col = conditionColumn(c);
  const column = col ? filterColumn(col) : columnText(c.column);
  return (c.path && pathText(column, c.path)) ?? column;
}

function valuesOf(c: FilterCondition): FilterLiteral[] {
  if (c.value === undefined) return [];
  return Array.isArray(c.value) ? c.value : [c.value];
}

const NUMBER_LIKE = /^\s*-?[0-9]+(?:\.[0-9]+)?\s*$/;

// Quoted text on a path compares as text, so an order comparison against a quoted number
// surprises: '10' < '9'. Dates and words order correctly as text, so they get no note.
export function textOrderNotice(ast: readonly FilterItem[]): string | null {
  for (const { condition: c } of filterLeaves(ast)) {
    if (!c.path || !["<", ">", "<=", ">=", "BETWEEN"].includes(c.op)) continue;
    if (valuesOf(c).some((v) => typeof v === "string" && NUMBER_LIKE.test(v)))
      return `${filterName(c)} is compared as text, so 10 comes before 9.`;
  }
  return null;
}

// Text inside JSON matches exactly, so a value that differs from a loaded one
// only by case finds nothing. Names that loaded value; null when there is none.
// Only for a lone condition: with others, any of them could have emptied the result.
export function caseOnlyHint(ast: readonly FilterItem[]): string | null {
  const data = lastRowsForView();
  const leaves = filterLeaves(ast);
  if (data === null || leaves.length !== 1) return null;
  for (const { condition: c, negated } of leaves) {
    if (!c.path || c.op !== "=" || c.not || negated || typeof c.value !== "string") continue;
    const col = conditionColumn(c, data.columns);
    if (!col) continue;
    const typed = c.value;
    const values = valuesAt(docsOf(data, col), c.path);
    if (values.some((v) => v.text === typed)) continue;
    const near = values.find((v) => v.text.toLowerCase() === typed.toLowerCase());
    if (near)
      return `Text inside JSON is matched exactly, so ${typed} is not ${near.text}. The loaded rows have ${String(c.path.at(-1))} = ${near.text}. Use ILIKE to ignore case.`;
  }
  return null;
}

// A server from before paths refuses the field as unknown, in one of a few
// wordings ("unknown field", "unknown key", "Unrecognized field").
export function olderServerMessage(e: unknown, ast: readonly FilterItem[]): string | null {
  if (!(e instanceof ApiError) || e.code !== "invalid_filter") return null;
  if (!filterLeaves(ast).some(({ condition }) => condition.path)) return null;
  if (!/\b(?:unknown|unrecognized)\b/i.test(e.message) || !/\bpath\b/.test(e.message)) return null;
  return "This server doesn't support JSON paths yet. Update ashurbanipal on the host to use them.";
}

const CHECKABLE_OPS = new Set<FilterOp>(["=", "!=", "IN", "IS NOT NULL"]);

// The applied filter's path conditions on this column that a document can show
// a match for. IS NULL matches by absence, so there is nothing to mark.
function markableConditions(col: Column): FilterCondition[] {
  return filterLeaves(getAppliedFilterAst())
    .filter(({ condition: c, negated }) => c.path && !c.not && !negated && c.op !== "IS NULL" && conditionNames(c, col))
    .map(({ condition }) => condition);
}

function hasOr(items: readonly FilterItem[]): boolean {
  return items.some((item) => item.logic === "OR" || (isFilterGroup(item) && hasOr(item.group)));
}

// Whether a member is the value, as every engine reads it: quoted text is its text, and a number
// or a boolean the same JSON value. An engine may find more, such as 1 for true.
function equalsNode(v: FilterLiteral, doc: Doc, node: DocNode): boolean {
  const text = compareText(doc, node);
  if (typeof v === "string") return text === v;
  if (typeof v === "boolean") return node.kind === "boolean" && text === String(v);
  return node.kind === "number" && Number(text) === Number(v.number);
}

// The members a document matched: equal to the value for = and IN, not equal
// for !=, present otherwise. A JSON null reads as NULL, so it never matches.
// Under OR a row can pass by another branch, so the page marks only what it can check here.
function matchedIn(doc: Doc, conditions: readonly FilterCondition[]): PathStep[][] {
  const paths: PathStep[][] = [];
  const anyOr = hasOr(getAppliedFilterAst());
  for (const c of conditions) {
    if (anyOr && !CHECKABLE_OPS.has(c.op)) continue;
    const path = c.path ?? [];
    const node = nodeAt(doc.root, path);
    if (!node || node.kind === "null") continue;
    const listed = valuesOf(c).some((v) => equalsNode(v, doc, node));
    if ((c.op === "=" || c.op === "IN") && !listed) continue;
    if (c.op === "!=" && listed) continue;
    paths.push(path);
  }
  return paths;
}

// The paths of the members the applied filter matched, for the trees to mark.
export function matchedPaths(col: Column, doc: Doc): PathStep[][] {
  return matchedIn(doc, markableConditions(col));
}

// The parts of a JSON cell's text that the applied filter matched, for the grid's wash.
export function matchSpans(col: Column, raw: string): { start: number; end: number }[] {
  const conditions = markableConditions(col);
  if (conditions.length === 0) return [];
  const doc = scanJson(raw);
  if (!doc) return [];
  const spans = matchedIn(doc, conditions)
    .flatMap((path) => spanAt(doc, path) ?? [])
    .sort((a, b) => a.start - b.start);
  // A member inside one already marked (a key under a matched object) adds nothing.
  const kept: { start: number; end: number }[] = [];
  for (const span of spans) if (span.start >= (kept.at(-1)?.end ?? 0)) kept.push(span);
  return kept;
}
