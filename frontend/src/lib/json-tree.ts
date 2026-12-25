// ---- JSON tree rendering: foldDoc turns a scanned document (lib/json-doc.ts) into a plain tree,
// testable without a DOM; renderNode draws it. ----

import type { PathStep } from "../core/types.js";
import type { Doc, DocNode } from "./json-doc.js";

export type JsonScalarKind = "null" | "bool" | "number" | "string" | "uuid";

const SCALAR_CLASS: Record<JsonScalarKind, string> = {
  null: "json-null",
  bool: "json-bool",
  number: "json-number",
  string: "json-string",
  uuid: "json-string json-uuid",
};

export type JsonNode =
  // `text` is what the tree shows; `value` what a path filter compares (null for a JSON null).
  | { kind: "scalar"; scalar: JsonScalarKind; text: string; value: string | null }
  | { kind: "empty"; open: "{" | "["; close: "}" | "]" }
  // `rest` is set by firstLines when the end is cut off: how many members are left out after `entries`.
  | {
      kind: "container";
      open: "{" | "[";
      close: "}" | "]";
      entries: { key?: string; node: JsonNode }[];
      rest?: number;
    };

type Prefix = (Node | string)[] | null;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function stringNode(value: string): JsonNode {
  return { kind: "scalar", scalar: UUID_RE.test(value) ? "uuid" : "string", text: JSON.stringify(value), value };
}

// A number shows (and filters by) its own text: 1.50, not 1.5.
export function foldDoc(doc: Doc, node: DocNode = doc.root): JsonNode {
  if (node.kind === "array") {
    const entries = node.items.map((item) => ({ node: foldDoc(doc, item) }));
    return entries.length === 0
      ? { kind: "empty", open: "[", close: "]" }
      : { kind: "container", open: "[", close: "]", entries };
  }
  if (node.kind === "object") {
    // A repeated key keeps its last value at its first position, as JSON.parse does.
    const last = new Map(node.entries.map((e) => [e.key, e.node]));
    const entries = [...last].map(([key, value]) => ({ key, node: foldDoc(doc, value) }));
    return entries.length === 0
      ? { kind: "empty", open: "{", close: "}" }
      : { kind: "container", open: "{", close: "}", entries };
  }
  if (node.kind === "string") return stringNode(node.value);
  if (node.kind === "null") return { kind: "scalar", scalar: "null", text: "null", value: null };
  const text = doc.text.slice(node.start, node.end);
  return { kind: "scalar", scalar: node.kind === "number" ? "number" : "bool", text, value: text };
}

export type LeafActions = (path: PathStep[], value: string | null, scalar: JsonScalarKind) => Node[];

export interface TreeOptions {
  leafActions?: LeafActions;
  // Members to mark with the wash a path filter's match gets in the grid.
  matched: readonly (readonly PathStep[])[];
  // With neither of these the whole tree is built and starts open, so the browser's find reaches all of it.
  compact?: CompactTree;
  // Draws only this many lines, without folds. A tree that has more gets the class json-cut.
  lines?: number;
}

/** A tree that starts partly folded, builds a container's members when it opens, and draws the first MEMBER_LIMIT. */
export interface CompactTree {
  // Runs from the line that stands for the members past the limit.
  showAll: () => void;
}

const MEMBER_LIMIT = 50;
const OPEN_DEPTH = 2;

type Container = Extract<JsonNode, { kind: "container" }>;

const stepAt = (node: Container, i: number): PathStep => node.entries[i].key ?? i;

const startsWith = (path: readonly PathStep[], prefix: readonly PathStep[]) =>
  path.length >= prefix.length && prefix.every((step, i) => step === path[i]);

/** Whether a compact tree folds this container at first: a deep or large one, unless a matched member would show in it. */
export function startsFolded(
  node: Container,
  path: readonly PathStep[],
  matched: readonly (readonly PathStep[])[],
): boolean {
  if (path.length < OPEN_DEPTH && node.entries.length <= MEMBER_LIMIT) return false;
  const drawn = node.entries.slice(0, MEMBER_LIMIT).map((_, i) => stepAt(node, i));
  return !matched.some((m) => m.length > path.length && startsWith(m, path) && drawn.includes(m[path.length]));
}

// What a folded container of a compact tree says it holds: `2,000 items`, `1 key`.
function sizeText(node: Container): string {
  const n = node.entries.length;
  const noun = node.open === "[" ? "item" : "key";
  return `${n.toLocaleString("en")} ${noun}${n === 1 ? "" : "s"}`;
}

/** The part of a document that its first `limit` drawn lines show. A container cut off has no closing line. */
export function firstLines(node: JsonNode, limit: number): JsonNode {
  let left = limit;
  const take = (n: JsonNode): JsonNode => {
    left--;
    if (n.kind !== "container") return n;
    const entries: Container["entries"] = [];
    for (const entry of n.entries) {
      if (left <= 0) break;
      entries.push({ ...entry, node: take(entry.node) });
    }
    if (left <= 0) return { ...n, entries, rest: n.entries.length - entries.length };
    left--;
    return { ...n, entries };
  };
  return take(node);
}

export function renderJsonTree(node: JsonNode, opts: TreeOptions): HTMLElement {
  const shown = opts.lines === undefined ? node : firstLines(node, opts.lines);
  const tree = renderNode(shown, null, false, [], opts);
  // The end is what gets cut, so the outermost container always shows it.
  if (shown.kind === "container" && shown.rest !== undefined) tree.classList.add("json-cut");
  return tree;
}

// prefix: [keySpan, ": "] for object entries, or null for array/top level.
function renderNode(node: JsonNode, prefix: Prefix, comma: boolean, path: PathStep[], opts: TreeOptions): HTMLElement {
  const marked = path.length > 0 && opts.matched.some((m) => m.length === path.length && startsWith(m, path));
  if (node.kind === "scalar") {
    const line = document.createElement("div");
    line.className = marked ? "json-line json-match" : "json-line";
    if (prefix) line.append(...prefix);
    line.append(scalarSpan(node));
    if (comma) line.append(",");
    const acts = opts.leafActions?.(path, node.value, node.scalar) ?? [];
    if (acts.length > 0) {
      const span = document.createElement("span");
      span.className = "json-acts";
      span.append(...acts);
      line.append(span);
    }
    return line;
  }

  if (node.kind === "empty") {
    const line = document.createElement("div");
    line.className = marked ? "json-line json-match" : "json-line";
    if (prefix) line.append(...prefix);
    const span = document.createElement("span");
    span.className = "json-punct";
    span.textContent = node.open + node.close + (comma ? "," : "");
    line.append(span);
    return line;
  }

  const treeNode = document.createElement("div");
  treeNode.className = marked ? "json-node json-match" : "json-node";

  const openLine = document.createElement("div");
  openLine.className = "json-line";
  const openBrace = document.createElement("span");
  openBrace.className = "json-punct";
  openBrace.textContent = node.open;
  if (prefix) openLine.append(...prefix);
  openLine.append(openBrace);

  const children = document.createElement("div");
  children.className = "json-children";
  const buildMembers = () => {
    const drawn = opts.compact ? node.entries.slice(0, MEMBER_LIMIT) : node.entries;
    const last = node.entries.length + (node.rest ?? 0) - 1;
    drawn.forEach((entry, i) => {
      const childPrefix = entry.key === undefined ? null : keyPrefix(entry.key);
      children.append(renderNode(entry.node, childPrefix, i < last, [...path, stepAt(node, i)], opts));
    });
    const rest = node.entries.length - drawn.length;
    if (opts.compact && rest > 0) children.append(restLine(rest, opts.compact.showAll));
  };
  treeNode.append(openLine, children);
  if (opts.lines !== undefined) buildMembers();
  else {
    const fold = document.createElement("button");
    fold.type = "button";
    fold.className = "json-fold";
    // Duplicates the closing line's punctuation/comma; only one is ever visible
    // (see .json-node.collapsed CSS), so no state to keep in sync.
    const ellipsis = document.createElement("span");
    ellipsis.className = "json-ellipsis";
    ellipsis.textContent = `${opts.compact ? `… ${sizeText(node)}` : "…"}${node.close}${comma ? "," : ""}`;
    openBrace.before(fold);
    openBrace.after(ellipsis);
    // hidden="until-found" keeps a folded block searchable by the browser's find,
    // which fires beforematch on it before revealing a match, so the fold follows.
    const setCollapsed = (collapsed: boolean) => {
      if (!collapsed && children.childElementCount === 0) buildMembers();
      treeNode.classList.toggle("collapsed", collapsed);
      if (collapsed) children.setAttribute("hidden", "until-found");
      else children.removeAttribute("hidden");
      fold.setAttribute("aria-expanded", String(!collapsed));
      fold.setAttribute("aria-label", collapsed ? "expand" : "collapse");
    };
    fold.onclick = () => setCollapsed(!treeNode.classList.contains("collapsed"));
    children.addEventListener("beforematch", () => setCollapsed(false));
    setCollapsed(opts.compact !== undefined && startsFolded(node, path, opts.matched));
  }

  if (node.rest === undefined) {
    const closeLine = document.createElement("div");
    closeLine.className = "json-line";
    const closeBrace = document.createElement("span");
    closeBrace.className = "json-punct";
    closeBrace.textContent = node.close + (comma ? "," : "");
    closeLine.append(closeBrace);
    treeNode.append(closeLine);
  }
  return treeNode;
}

function restLine(rest: number, showAll: CompactTree["showAll"]): HTMLElement {
  const line = document.createElement("div");
  line.className = "json-line";
  const more = document.createElement("button");
  more.type = "button";
  more.className = "json-rest";
  more.textContent = `… ${rest.toLocaleString("en")} more`;
  more.title = "show the whole value";
  more.onclick = showAll;
  line.append(more);
  return line;
}

function keyPrefix(key: string): (Node | string)[] {
  const span = document.createElement("span");
  span.className = "json-key";
  span.textContent = JSON.stringify(key);
  return [span, ": "];
}

function scalarSpan(node: { scalar: JsonScalarKind; text: string }): HTMLSpanElement {
  const span = document.createElement("span");
  span.className = SCALAR_CLASS[node.scalar];
  span.textContent = node.text;
  return span;
}
