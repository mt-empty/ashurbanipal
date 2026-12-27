import type {
  ColumnClass,
  ColumnOperand,
  FilterCondition,
  FilterGroup,
  FilterItem,
  FilterLiteral,
  FilterOp,
  PathStep,
} from "../core/types.js";

// ==== Filter DSL parser (box text → wire AST, spec/protocol.md §5.4.2) ====
// Iterative, with an explicit stack of open groups, so pathological input can't grow the call stack
// (spec/filter-dsl.md A9). Error positions are UTF-8 byte offsets into the input.
const FILTER_MAX_CONDITIONS = 10;
const FILTER_MAX_DEPTH = 3;
// spec/protocol.md §5.4.2: the server refuses anything past these, so the parser does too.
const PATH_MAX_STEPS = 8;
const PATH_MAX_KEY_BYTES = 255;
const PATH_MAX_INDEX = 2 ** 31 - 1;

const utf8 = new TextEncoder();

// AND/OR/NOT are always keywords where a value could stand.
const RESERVED_WORD_RE = /^(AND|OR|NOT)$/i;
// What a value may be without quotes, as in SQL: a number, true or false.
const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const BOOLEAN_RE = /^(?:true|false)$/i;
const isBareValue = (text: string): boolean => NUMBER_RE.test(text) || BOOLEAN_RE.test(text);
// Operators from other languages, checked before the real ones so `!==` isn't read as `!=`.
const OPERATOR_TYPOS = [
  ["!==", "!="],
  ["==", "="],
  ["=>", ">="],
  ["=<", "<="],
] as const;

// The view's column names by join position (one list in a table view), for
// matching an unquoted name without regard to case. `complete` says the lists
// hold every column, so a name in none of them is unknown.
export interface FilterColumns {
  names: readonly (readonly string[])[];
  complete: boolean;
}

// frontend/test/filter-dsl.test.ts asserts `.position` off a caught error —
// it must stay a real own property on the thrown object, not just baked into
// the message string.
class FilterDslError extends Error {
  position: number;
  // `position` is a UTF-8 byte offset (the wire contract); `index` is the same spot as a string index.
  index: number;
  constructor(message: string, position: number, index: number) {
    super(`${message} at position ${position}`);
    this.position = position;
    this.index = index;
  }
}

type ColumnRef = { column: string; join?: number; path?: PathStep[] };
type SimpleCondition = ColumnRef & {
  op: FilterOp;
  value?: FilterLiteral | FilterLiteral[];
  valueColumn?: ColumnOperand;
  not?: boolean;
};

// Why a key cannot go in a path (spec/protocol.md §5.4.2 refuses it), or null when it can.
function badPathKey(key: string): string | null {
  if (key === "") return "a key can't be empty";
  if (/["\\]/.test(key)) return "a key can't contain \" or \\";
  for (const c of key) if (c < " ") return "a key can't contain a control character";
  if (utf8.encode(key).length > PATH_MAX_KEY_BYTES) return `a key is at most ${PATH_MAX_KEY_BYTES} bytes`;
  return null;
}

// The arrow at `i` (`->>` before `->`, so `a->>b` is one arrow), as its length; 0 if none.
function arrowAt(text: string, i: number): number {
  if (text.startsWith("->>", i)) return 3;
  return text.startsWith("->", i) ? 2 : 0;
}

// The known name closest to `name` by edit distance, ignoring case; null when none is close.
function closestName(name: string, known: readonly string[]): string | null {
  const a = name.toLowerCase();
  let best: string | null = null;
  let bestDistance = Math.max(2, Math.floor(a.length / 3)) + 1;
  for (const k of known) {
    const b = k.toLowerCase();
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const row = [i];
      for (let j = 1; j <= b.length; j++)
        row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = row;
    }
    if (prev[b.length] < bestDistance) {
      best = k;
      bestDistance = prev[b.length];
    }
  }
  return best;
}

// `aliases` are a join view's table aliases in position order (spec/filter-dsl.md
// §3): qualified columns resolve against them and every condition carries its
// `join`. Without it a qualified column is a parse error.
export function parseFilterDsl(input: string, aliases?: readonly string[], columns?: FilterColumns): FilterItem[] {
  return parseFilterText(input, aliases, columns).ast;
}

// parseFilterDsl, plus the input with each unquoted column that matched by case
// rewritten to the column's own spelling, so the text reads back without `columns`.
export function parseFilterText(
  input: string,
  aliases?: readonly string[],
  columns?: FilterColumns,
): { ast: FilterItem[]; text: string } {
  const renames: { start: number; end: number; name: string }[] = [];
  const ast = parseConditions(input, aliases, columns, renames);
  let text = input;
  for (const r of renames.reverse()) text = text.slice(0, r.start) + columnText(r.name) + text.slice(r.end);
  return { ast, text };
}

function parseConditions(
  input: string,
  aliases: readonly string[] | undefined,
  columns: FilterColumns | undefined,
  renames: { start: number; end: number; name: string }[],
): FilterItem[] {
  const err = (message: string, index: number): FilterDslError => {
    const position = new TextEncoder().encode(input.slice(0, index)).length;
    return new FilterDslError(message, position, index);
  };
  let pos = 0;
  // Peeks return the full code point (length 2 for astral chars) so
  // surrogate pairs are never split mid-character while advancing.
  const peekAt = (i: number): string | null => {
    if (i >= input.length) return null;
    const cp = input.codePointAt(i);
    return cp === undefined ? null : String.fromCodePoint(cp);
  };
  const peek = (): string | null => peekAt(pos);
  const isWs = (c: string): boolean => /\s/.test(c);
  const skipWsOptional = (): void => {
    let c = peek();
    while (c !== null && isWs(c)) {
      pos += c.length;
      c = peek();
    }
  };
  const skipWsRequired = (): void => {
    const start = pos;
    skipWsOptional();
    if (pos === start) throw err("expected whitespace", start);
  };
  // Case-insensitive with a word-boundary check so LIKELY isn't misread
  // as LIKE; ASCII-only folding so fullwidth/confusable chars never match.
  const matchKeyword = (keyword: string): boolean => {
    for (let i = 0; i < keyword.length; i++) {
      const c = input[pos + i];
      if (c === undefined) return false;
      const folded = c >= "a" && c <= "z" ? String.fromCharCode(c.charCodeAt(0) - 32) : c;
      if (folded !== keyword[i]) return false;
    }
    const next = peekAt(pos + keyword.length);
    return !(next !== null && (next === "_" || /[\p{L}\p{N}]/u.test(next)));
  };
  const consumeKeyword = (keyword: string): boolean => {
    if (!matchKeyword(keyword)) return false;
    pos += keyword.length;
    return true;
  };
  const parseName = (): string => {
    const start = pos;
    const first = peek();
    if (first === null || !/^[a-zA-Z_]$/.test(first)) throw err("expected column name", start);
    pos += 1;
    let c = peek();
    while (c !== null && /^[a-zA-Z0-9_]$/.test(c)) {
      pos += 1;
      c = peek();
    }
    return input.slice(start, pos);
  };
  // A table alias or a column name in double quotes; a doubled "" decodes to a single literal ".
  const parseQuotedName = (): string => {
    const start = pos;
    pos += 1; // opening quote
    let name = "";
    for (;;) {
      const c = peek();
      if (c === null) throw err("unterminated quoted name", start);
      if (c === '"') {
        pos += 1;
        if (peek() === '"') {
          name += '"';
          pos += 1;
        } else break;
      } else {
        name += c;
        pos += c.length;
      }
    }
    if (name === "") throw err("a quoted name can't be empty", start);
    return name;
  };
  // A bare NOT is the condition prefix wherever a column could start, so it is never a column.
  const parseNamePart = (): { name: string; quoted: boolean; start: number } => {
    const start = pos;
    if (peek() === '"') return { name: parseQuotedName(), quoted: true, start };
    const name = parseName();
    if (/^NOT$/i.test(name))
      throw err(`bare ${name} is always a keyword; quote it to use it as a column: "${name}"`, start);
    return { name, quoted: false, start };
  };
  // An unquoted name matches a column ignoring case, as SQL engines read it; a quoted one matches exactly.
  // `operand` marks the right side of a comparison, where an unknown name was most likely meant as text.
  const resolveColumn = (
    part: { name: string; quoted: boolean; start: number },
    join: number,
    operand = false,
  ): string => {
    const known = columns?.names[join];
    if (!known || known.includes(part.name)) return part.name;
    if (!part.quoted) {
      const folded = part.name.toLowerCase();
      // A list of only the shown columns may lack an exact match, so it folds only to the
      // lowercase form, as Postgres reads the name; MySQL and SQLite can't hold both.
      const matches = columns?.complete
        ? known.filter((k) => k.toLowerCase() === folded)
        : known.filter((k) => k === folded);
      if (matches.length === 1) {
        renames.push({ start: part.start, end: pos, name: matches[0] });
        return matches[0];
      }
      if (matches.length > 1)
        throw err(
          `${part.name} matches ${matches.map((m) => `"${m}"`).join(" and ")}; quote the one you mean`,
          part.start,
        );
    }
    if (!columns?.complete) return part.name;
    const near = closestName(part.name, known);
    const hint = operand ? `${near ? " Text" : "; text"} takes single quotes: ${quoted(part.name)}` : "";
    throw err(`unknown column ${part.name}${near ? `; did you mean ${columnText(near)}?` : ""}${hint}`, part.start);
  };
  const parseColumnName = (): ColumnRef => {
    const start = pos;
    const first = parseNamePart();
    if (peek() !== ".") return { column: resolveColumn(first, 0), ...(aliases ? { join: 0 } : {}) };
    if (!aliases) throw err("qualified column names are only allowed in a join view; a JSON key takes ->", start);
    pos += 1;
    const part = parseNamePart();
    if (peek() === ".") throw err("a column takes one table alias only", pos);
    const join = aliases.indexOf(first.name);
    if (join < 0) throw err(`unknown table alias ${first.name}`, start);
    return { column: resolveColumn(part, join), join };
  };
  // A doubled '' decodes to a single literal '.
  const parseQuotedValue = (): string => {
    const start = pos;
    pos += 1; // opening quote
    let value = "";
    for (;;) {
      const c = peek();
      if (c === null) throw err("unterminated quoted value", start);
      if (c === "'") {
        pos += 1;
        if (peek() === "'") {
          value += "'";
          pos += 1;
        } else break;
      } else {
        value += c;
        pos += c.length;
      }
    }
    return value;
  };
  const parsePathStep = (): PathStep => {
    const start = pos;
    const c = peek();
    if (c === "'") {
      const key = parseQuotedValue();
      const bad = badPathKey(key);
      if (bad) throw err(bad, start);
      return key;
    }
    if (c !== null && c >= "0" && c <= "9") {
      while (/^[0-9]$/.test(peek() ?? "")) pos += 1;
      const index = Number(input.slice(start, pos));
      if (index > PATH_MAX_INDEX) throw err(`an index is at most ${PATH_MAX_INDEX}`, start);
      return index;
    }
    if (c === null || !/^[a-zA-Z_]$/.test(c)) throw err("expected a key or an index after ->", start);
    return parseName();
  };
  // `before` is the column and path up to the misplaced spaces; the hint names the step after them.
  const spacesError = (before: string, at: number, stepAt: number): FilterDslError => {
    const step = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|'(?:[^']|'')*')/.exec(input.slice(stepAt));
    return err(`remove the spaces around ->${step ? `: write ${before}->${step[0]}` : ""}`, at);
  };
  // A column with its path; no whitespace inside, the same rule as the alias dot.
  const parseColumn = (): ColumnRef => {
    const columnStart = pos;
    const ref = parseColumnName();
    const path: PathStep[] = [];
    for (;;) {
      const arrowStart = pos;
      const arrow = arrowAt(input, pos);
      if (arrow === 0) {
        skipWsOptional();
        const spaced = pos > arrowStart ? arrowAt(input, pos) : 0;
        if (spaced > 0) {
          const at = pos;
          pos += spaced;
          skipWsOptional();
          throw spacesError(input.slice(columnStart, arrowStart), at, pos);
        }
        pos = arrowStart;
        if (peek() === "[" || input.startsWith("#>", pos)) throw err("write a JSON path with ->", pos);
        break;
      }
      pos += arrow;
      skipWsOptional();
      if (pos > arrowStart + arrow) throw spacesError(input.slice(columnStart, arrowStart), pos, pos);
      if (path.length === PATH_MAX_STEPS) throw err(`a path has at most ${PATH_MAX_STEPS} steps`, pos);
      path.push(parsePathStep());
    }
    return path.length > 0 ? { ...ref, path } : ref;
  };
  // A bare token runs to whitespace, a quote, a comma or a parenthesis; only a
  // number, true or false may stand bare. A bare NULL never matches in SQL, so
  // `nullMessage` points to IS NULL instead.
  const parseValue = (nullMessage: string): FilterLiteral => {
    if (peek() === "'") return parseQuotedValue();
    const bare = parseBareValue(nullMessage);
    return BOOLEAN_RE.test(bare) ? bare.toLowerCase() === "true" : { number: bare };
  };
  // A pattern is text however it was typed, so `LIKE 5` is `LIKE '5'`.
  const parsePattern = (op: "LIKE" | "ILIKE"): string =>
    peek() === "'" ? parseQuotedValue() : parseBareValue(comparisonNull(op));
  const parseBareValue = (nullMessage: string): string => {
    const start = pos;
    let c = peek();
    while (c !== null && !isWs(c) && !"'(),".includes(c)) {
      pos += c.length;
      c = peek();
    }
    const value = input.slice(start, pos);
    if (value === "") throw err(c === "(" ? "a value can't be in parentheses" : "expected value", start);
    if (isBareValue(value)) return value;
    if (RESERVED_WORD_RE.test(value))
      throw err(`bare ${value} is always a keyword here; quote it to use as a value`, start);
    if (/^NULL$/i.test(value)) throw err(nullMessage, start);
    if (value.startsWith('"')) {
      const close = input.indexOf('"', start + 1);
      const text = close < 0 ? value.slice(1) : input.slice(start + 1, close);
      throw err(`text takes single quotes: '${text.replace(/'/g, "''")}'`, start);
    }
    throw err(`put text in single quotes: '${value}'`, start);
  };
  // A bare word on the right of a comparison is a column, as in SQL, unless it is a
  // value word (true, false) or one with its own message (NULL, AND, OR, NOT).
  const startsOperandColumn = (): boolean => {
    const c = peek();
    if (c === '"') return true;
    if (c === null || !/^[a-zA-Z_]$/.test(c)) return false;
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(input.slice(pos))?.[0] ?? "";
    return !BOOLEAN_RE.test(word) && !RESERVED_WORD_RE.test(word) && !/^NULL$/i.test(word);
  };
  // The right side of a symbol operator: a column, or a value. A name followed by
  // anything but whitespace, `)` or the end (`b-c`) is read as a value, for its message.
  const parseOperand = (op: FilterOp): Pick<SimpleCondition, "value" | "valueColumn"> => {
    const start = pos;
    if (startsOperandColumn()) {
      const first = parseNamePart();
      let part = first;
      let join = 0;
      if (peek() === ".") {
        if (!aliases) throw err("qualified column names are only allowed in a join view; a JSON key takes ->", start);
        pos += 1;
        part = parseNamePart();
        join = aliases.indexOf(first.name);
        if (join < 0) throw err(`unknown table alias ${first.name}`, start);
      }
      if (arrowAt(input, pos) > 0) throw err("a column comparison takes no JSON path", pos);
      const next = peek();
      if (next === null || isWs(next) || next === ")") {
        const column = resolveColumn(part, join, true);
        return { valueColumn: { column, ...(aliases ? { join } : {}) } };
      }
      pos = start;
    }
    return { value: parseValue(comparisonNull(op)) };
  };
  const comparisonNull = (op: FilterOp): string =>
    op === "=" ? "use IS NULL" : op === "!=" ? "use IS NOT NULL" : "NULL never matches; use IS NULL or IS NOT NULL";
  const parseListItem = (): FilterLiteral => parseValue("NULL cannot be in a list; use IS NULL");
  const parseBound = (): FilterLiteral => parseValue("NULL cannot be a BETWEEN bound; use IS NULL");
  const parseList = (): FilterLiteral[] => {
    skipWsOptional();
    if (peek() !== "(") throw err("expected ( to start the list", pos);
    pos += 1;
    skipWsOptional();
    if (peek() === ")") throw err("empty list", pos);
    const items: FilterLiteral[] = [];
    for (;;) {
      items.push(parseListItem());
      skipWsOptional();
      const c = peek();
      if (c === null) throw err("unterminated list", pos);
      pos += 1;
      if (c === ")") return items;
      if (c !== ",") throw err("expected , or )", pos - 1);
      skipWsOptional();
    }
  };
  // Symbolic operators longest-first so >=/<= aren't misread as >/< plus
  // a bare =... value.
  const parseOperator = (): FilterOp => {
    const start = pos;
    if (consumeKeyword("ILIKE")) return "ILIKE";
    if (consumeKeyword("LIKE")) return "LIKE";
    for (const [typo, fix] of OPERATOR_TYPOS)
      if (input.startsWith(typo, pos)) throw err(`write ${fix}, not ${typo}`, start);
    for (const sym of [">=", "<=", "<>", "!=", ">", "<", "="] as const) {
      if (input.startsWith(sym, pos)) {
        pos += sym.length;
        return sym === "<>" ? "!=" : sym;
      }
    }
    throw err("expected operator (one of = != >= <= > < LIKE ILIKE IN BETWEEN, or IS [NOT] NULL)", start);
  };
  // Speculatively tries the word-operator branches (IS [NOT] NULL, [NOT] IN,
  // [NOT] BETWEEN) and rewinds to right after the column if none applies.
  const parseSimpleCondition = (): SimpleCondition => {
    const ref = parseColumn();
    const afterColumn = pos;
    const wsChar = peek();
    if (wsChar !== null && isWs(wsChar)) {
      skipWsOptional();
      if (consumeKeyword("IS")) {
        skipWsRequired();
        const isNot = consumeKeyword("NOT");
        if (isNot) skipWsRequired();
        if (!consumeKeyword("NULL")) throw err("expected NULL", pos);
        return { ...ref, op: isNot ? "IS NOT NULL" : "IS NULL" };
      }
      const notStart = pos;
      const negated = consumeKeyword("NOT");
      if (negated) skipWsRequired();
      const wordOp = (): SimpleCondition | null => {
        if (consumeKeyword("IN")) return { ...ref, op: "IN", value: parseList() };
        if (!consumeKeyword("BETWEEN")) return null;
        skipWsRequired();
        const lo = parseBound();
        skipWsRequired();
        if (!consumeKeyword("AND")) throw err("expected AND between the BETWEEN bounds", pos);
        skipWsRequired();
        return { ...ref, op: "BETWEEN", value: [lo, parseBound()] };
      };
      const simple = wordOp();
      if (simple) return negated ? { ...simple, not: true } : simple;
      if (negated) {
        const like = consumeKeyword("ILIKE") ? "ILIKE" : consumeKeyword("LIKE") ? "LIKE" : null;
        if (!like) throw err("NOT here must be followed by IN, BETWEEN, LIKE or ILIKE", notStart);
        skipWsOptional();
        return { ...ref, op: like, value: parsePattern(like), not: true };
      }
      pos = afterColumn;
    }
    skipWsOptional();
    const op = parseOperator();
    skipWsOptional();
    if (op === "LIKE" || op === "ILIKE") return { ...ref, op, value: parsePattern(op) };
    const operandStart = pos;
    const operand = parseOperand(op);
    if (operand.valueColumn && ref.path) throw err("a column comparison takes no JSON path", operandStart);
    return { ...ref, op, ...operand };
  };

  // The items of the innermost open group (the filter itself at the bottom),
  // and for each open group the items around it and what its "(" carried.
  let items: FilterItem[] = [];
  const open: { outer: FilterItem[]; logic: "AND" | "OR" | null; not: boolean }[] = [];
  let leaves = 0;
  let pendingLogic: "AND" | "OR" | null = null;
  for (;;) {
    let not = false;
    const notStart = pos;
    if (matchKeyword("NOT")) {
      pos += 3;
      skipWsOptional();
      if (peek() !== "(" && pos === notStart + 3) throw err("expected whitespace", pos);
      not = true;
      if (matchKeyword("NOT")) throw err("double negation: NOT can't be repeated", pos);
    }
    if (peek() === "(") {
      if (open.length === FILTER_MAX_DEPTH) throw err(`parentheses nest at most ${FILTER_MAX_DEPTH} deep`, pos);
      open.push({ outer: items, logic: pendingLogic, not });
      items = [];
      pendingLogic = null;
      pos += 1;
      skipWsOptional();
      if (pos >= input.length) throw err("( is not closed", pos);
      if (peek() === ")") throw err("empty parentheses: a group needs a condition", pos);
      continue;
    }
    const simple = parseSimpleCondition();
    if (not && simple.not) throw err("double negation", notStart);
    not = not || simple.not === true;
    // Optional wire fields are omitted, never null/false-filled (§5.4.2).
    const condition: FilterCondition = {
      ...(pendingLogic ? { logic: pendingLogic } : {}),
      ...(not ? { not: true } : {}),
      column: simple.column,
      ...(simple.join !== undefined ? { join: simple.join } : {}),
      ...(simple.path ? { path: simple.path } : {}),
      op: simple.op,
      ...(simple.value !== undefined ? { value: simple.value } : {}),
      ...(simple.valueColumn ? { value_column: simple.valueColumn } : {}),
    };
    items.push(condition);
    leaves += 1;
    if (leaves > FILTER_MAX_CONDITIONS) throw err(`too many conditions (max ${FILTER_MAX_CONDITIONS})`, pos);
    let gapStart = pos;
    let closedGroup = false;
    skipWsOptional();
    while (peek() === ")") {
      const group = open.pop();
      if (!group) throw err("unexpected ): no ( to close", pos);
      const closed: FilterGroup = {
        ...(group.logic ? { logic: group.logic } : {}),
        ...(group.not ? { not: true } : {}),
        group: items,
      };
      items = group.outer;
      items.push(closed);
      pos += 1;
      gapStart = pos;
      closedGroup = true;
      skipWsOptional();
    }
    if (pos >= input.length) {
      if (open.length > 0) throw err("( is not closed", pos);
      break;
    }
    const logicStart = pos;
    const symbolic = input.startsWith("&&", pos) ? "AND" : input.startsWith("||", pos) ? "OR" : null;
    if (symbolic) throw err(`write ${symbolic}, not ${input.slice(pos, pos + 2)}`, logicStart);
    if (pos === gapStart && !closedGroup) throw err("expected whitespace", pos);
    if (consumeKeyword("AND")) pendingLogic = "AND";
    else if (consumeKeyword("OR")) pendingLogic = "OR";
    else throw err("expected AND or OR", logicStart);
    const afterLogic = pos;
    skipWsOptional();
    if (pos >= input.length || peek() === ")") throw err(`a condition is missing after ${pendingLogic}`, logicStart);
    if (pos === afterLogic && peek() !== "(") throw err("expected whitespace", pos);
  }
  return items;
}

export function isFilterGroup(item: FilterItem): item is FilterGroup {
  return "group" in item;
}

// Every condition of a filter in text order, groups opened; `negated` says a
// group around it carries NOT.
export function filterLeaves(items: readonly FilterItem[]): { condition: FilterCondition; negated: boolean }[] {
  const leaves: { condition: FilterCondition; negated: boolean }[] = [];
  const walk = (list: readonly FilterItem[], negated: boolean): void => {
    for (const item of list)
      if (isFilterGroup(item)) walk(item.group, negated || item.not === true);
      else leaves.push({ condition: item, negated });
  };
  walk(items, false);
  return leaves;
}

// Non-throwing sibling for restore paths (URL-sourced filter) that must
// discard a bad filter silently (ui-guidelines R5) rather than surface it,
// unlike a live submission through submitFilter().
export function tryParseFilterDsl(input: string, aliases?: readonly string[]): FilterItem[] | null {
  try {
    return parseFilterDsl(input, aliases);
  } catch {
    return null;
  }
}

// ---- click-to-filter: compose "column op value" into #filter and apply ----
// Every cell value is fetched as text, and written back by its column's type, so
// the database reads it as the value it came from. Of the user's own text, only
// composeFilter reads one fact: whether it has a top-level OR.
const quoted = (value: string): string => `'${value.replace(/'/g, "''")}'`;

// Bare only for a number or boolean in a column of that class, as SQL writes it; everything
// else takes quotes, text that looks like a number and a value of unknown class included.
export function quoteFilterValue(value: string, cls?: ColumnClass): string {
  const number = (cls === "number" || cls === "float" || cls === "boolean") && NUMBER_RE.test(value);
  return number || (cls === "boolean" && BOOLEAN_RE.test(value)) ? value : quoted(value);
}

// A filter value as text, however it was typed.
export function literalText(value: FilterLiteral): string {
  return typeof value === "object" ? value.number : String(value);
}

// `column` is already as the box writes it (columnText, or the join view's
// filterColumn); value is omitted for a valueless predicate (IS NULL).
// quoteFilterValue guarantees the clause parses like a hand-typed one.
export function filterClause(column: string, op: FilterOp, value?: string, cls?: ColumnClass): string {
  return value === undefined ? `${column} ${op}` : `${column} ${op} ${quoteFilterValue(value, cls)}`;
}

// What an `=` button writes for this value (IS NULL for null).
export function eqClause(column: string, raw: string | null, cls?: ColumnClass): string {
  return raw == null ? filterClause(column, "IS NULL") : filterClause(column, "=", raw, cls);
}

// What the same button writes to exclude the value (IS NOT NULL for null).
export function neClause(column: string, raw: string | null, cls?: ColumnClass): string {
  return raw == null ? filterClause(column, "IS NOT NULL") : filterClause(column, "!=", raw, cls);
}

// The two clauses a click-to-filter button can add: match the value, or exclude it.
export interface ClickClauses {
  eq: string;
  ne: string;
}

// How a held key adds a click's clause to the filter box's text.
export type ComposeMode = "and" | "or" | "not";

// Appends the clause to `base` (the box's text, applied or not). AND binds
// tighter than OR, so an AND after a top-level OR wraps `base` in a group.
// Text that doesn't parse is wrapped too, so it keeps its meaning once fixed.
export function composeFilter(
  base: string,
  clauses: ClickClauses,
  mode: ComposeMode,
  aliases?: readonly string[],
): string {
  const clause = mode === "not" ? clauses.ne : clauses.eq;
  const text = base.trim();
  if (text === "") return clause;
  if (mode === "or") return `${text} OR ${clause}`;
  const items = tryParseFilterDsl(text, aliases);
  const topLevelOr = items?.some((item) => item.logic === "OR") ?? true;
  return topLevelOr ? `(${text}) AND ${clause}` : `${text} AND ${clause}`;
}

// A column with its path as the box writes it: a bare name, digits for an
// index, else a quoted key. Null when a key can't be written or the path is too deep.
export function pathText(column: string, path: readonly PathStep[]): string | null {
  if (path.length > PATH_MAX_STEPS) return null;
  let text = column;
  for (const step of path) {
    const written = pathStepText(step);
    if (written === null) return null;
    text += `->${written}`;
  }
  return text;
}

// One path step as the box writes it, or null for a key it can't hold.
export function pathStepText(step: PathStep): string | null {
  if (typeof step === "number") return String(step);
  if (badPathKey(step)) return null;
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(step) ? step : quoted(step);
}

// Both click clauses for a value inside a JSON column; null when pathText can't write the path.
// `true` and `false` take quotes: MariaDB and SQLite have no JSON boolean, so bare they match 1 and 0 too.
export function pathClickClauses(
  column: string,
  path: readonly PathStep[],
  raw: string | null,
  isNumber: boolean,
): ClickClauses | null {
  const lhs = pathText(column, path);
  const cls = isNumber ? "number" : "text";
  return lhs === null ? null : { eq: eqClause(lhs, raw, cls), ne: neClause(lhs, raw, cls) };
}

// A column name as the box writes it: bare when it reads back as that name on either side of an
// operator, else in double quotes. On the right, true/false/NULL are values and AND/OR keywords.
export function columnText(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !/^(?:NOT|AND|OR|NULL|TRUE|FALSE)$/i.test(name)
    ? name
    : `"${name.replace(/"/g, '""')}"`;
}

// AND of `column = value` over raw column names, each value of the class it was read from: a
// composite key's link.
export function filterClauses(pairs: { column: string; value: string; cls: ColumnClass | undefined }[]): string {
  return pairs.map((p) => filterClause(columnText(p.column), "=", p.value, p.cls)).join(" AND ");
}

// Where parseFilterDsl rejects `input`, as a string index; null when it parses.
export function filterDslErrorAt(
  input: string,
  aliases?: readonly string[],
  columns?: FilterColumns,
): { index: number; message: string } | null {
  try {
    parseFilterDsl(input, aliases, columns);
    return null;
  } catch (e) {
    if (!(e instanceof FilterDslError)) return null;
    return { index: e.index, message: e.message };
  }
}
