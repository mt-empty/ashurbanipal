package ashurbanipal

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
)

// Bounds for GET /api/tables/join (spec/protocol.md §5.11.1).
const (
	MaxJoinTables = 8
	MaxJoinPairs  = 16
)

// BadJoinError is anything wrong with a join value (spec/protocol.md §5.11.1):
// its shape, or an unknown table or column. The handler maps it to 400
// invalid_join.
type BadJoinError struct {
	Reason string
}

func (e *BadJoinError) Error() string { return "invalid join: " + e.Reason }

func badJoin(format string, args ...interface{}) *BadJoinError {
	return &BadJoinError{Reason: fmt.Sprintf(format, args...)}
}

// BadParamError is a request parameter outside its allowed values; 400 invalid_parameter.
type BadParamError struct {
	Reason string
}

func (e *BadParamError) Error() string { return "invalid parameter: " + e.Reason }

// UnsortableError is a sort on a column whose type has no ordering; 400
// unsortable_column.
type UnsortableError struct {
	Column string
}

func (e *UnsortableError) Error() string {
	return fmt.Sprintf("cannot sort by %s: its type has no ordering", e.Column)
}

// UngroupableError is a value-counts column whose type has no equality
// (spec/protocol.md §5.13). Maps to ungroupable_column.
type UngroupableError struct {
	Column string
}

func (e *UngroupableError) Error() string {
	return fmt.Sprintf("cannot group by %s: its type has no equality", e.Column)
}

// unknownJoinTable reports a table named in the join value as a bad join;
// a NotReadableError stays as it is.
func unknownJoinTable(err error) error {
	var na *NotAllowedError
	if errors.As(err, &na) && na.Kind == NotAllowedTable {
		return badJoin("unknown %s", na.What)
	}
	return err
}

// ColumnPos names a column of the table at a position (0 is the base table).
type ColumnPos struct {
	Join   int
	Column string
}

// OnPair is one comparison of a join's on: Left Op Right.
type OnPair struct {
	Left  ColumnPos
	Op    string
	Right string
}

// pairOps are the operators an on pair may use, each with its SQL.
var pairOps = map[string]string{"=": "=", "!=": "!=", "<": "<", "<=": "<=", ">": ">", ">=": ">="}

type JoinEntry struct {
	Left   bool // false is an inner join
	Table  string
	Schema *string // nil means the request's resolved schema
	On     []OnPair
}

// JoinSpec is the decoded join parameter. Positions: 0 is Table, 1.. the
// entries of Joins in order.
type JoinSpec struct {
	Table   string
	Schema  *string // nil means the request's resolved schema
	Joins   []JoinEntry
	Columns []ColumnPos // nil means every column of every table
}

// TableRef is one position's own schema (nil: the request's) and table.
type TableRef struct {
	Schema *string
	Table  string
}

// TableRefs returns the schema and table at each position.
func (s JoinSpec) TableRefs() []TableRef {
	refs := []TableRef{{Schema: s.Schema, Table: s.Table}}
	for _, j := range s.Joins {
		refs = append(refs, TableRef{Schema: j.Schema, Table: j.Table})
	}
	return refs
}

// tableSchemas resolves each position's schema: its own, which must be in
// listed (§5.7), or else request. An unlisted one is invalid_join, never
// unknown_schema, which belongs to the schema parameter.
func tableSchemas(refs []TableRef, request string, listed []string) ([]string, error) {
	out := make([]string, len(refs))
	for i, r := range refs {
		if r.Schema == nil {
			out[i] = request
			continue
		}
		if _, ok := findExact(listed, *r.Schema); !ok {
			return nil, badJoin("unknown schema %q", *r.Schema)
		}
		out[i] = *r.Schema
	}
	return out, nil
}

type wireColumnPos struct {
	Join   *int    `json:"join"`
	Column *string `json:"column"`
}

type wireOnPair struct {
	Left  *wireColumnPos `json:"left"`
	Op    *string        `json:"op"`
	Right *string        `json:"right"`
}

type wireJoinEntry struct {
	Type   *string         `json:"type"`
	Table  *string         `json:"table"`
	Schema json.RawMessage `json:"schema"`
	On     []wireOnPair    `json:"on"`
}

type wireJoinSpec struct {
	Table   *string          `json:"table"`
	Schema  json.RawMessage  `json:"schema"`
	Joins   []wireJoinEntry  `json:"joins"`
	Columns *[]wireColumnPos `json:"columns"`
}

// optionalSchema decodes an own schema: absent is nil, and anything but a
// JSON string, null included, is a bad join (§5.11.1).
func optionalSchema(raw json.RawMessage, what string) (*string, error) {
	if raw == nil {
		return nil, nil
	}
	var s *string
	if err := json.Unmarshal(raw, &s); err != nil || s == nil {
		return nil, badJoin("%s: schema must be a string", what)
	}
	return s, nil
}

func (w *wireColumnPos) toPos(what string) (ColumnPos, error) {
	if w == nil || w.Join == nil || w.Column == nil {
		return ColumnPos{}, badJoin("%s needs join and column", what)
	}
	if *w.Join < 0 {
		return ColumnPos{}, badJoin("%s: join position %d is negative", what, *w.Join)
	}
	return ColumnPos{Join: *w.Join, Column: *w.Column}, nil
}

var joinKeys = keyShape{
	"table":  nil,
	"schema": nil,
	"joins": keyShape{
		"type":   nil,
		"table":  nil,
		"schema": nil,
		"on":     keyShape{"left": keyShape{"join": nil, "column": nil}, "op": nil, "right": nil},
	},
	"columns": keyShape{"join": nil, "column": nil},
}

// ParseJoin validates the join object's structure only; planJoin checks names
// against the catalog.
func ParseJoin(raw string) (JoinSpec, error) {
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.DisallowUnknownFields()
	var w wireJoinSpec
	if err := dec.Decode(&w); err != nil {
		return JoinSpec{}, badJoin("join must be a JSON object of the documented shape: %s", err)
	}
	if _, err := dec.Token(); err != io.EOF {
		return JoinSpec{}, badJoin("join must be a single JSON object")
	}
	if err := checkKeys(raw, joinKeys); err != nil {
		return JoinSpec{}, badJoin("join must be a JSON object of the documented shape: %s", err)
	}
	if w.Table == nil {
		return JoinSpec{}, badJoin("join needs a table")
	}
	if len(w.Joins) == 0 {
		return JoinSpec{}, badJoin("join needs at least one entry in joins")
	}
	if len(w.Joins)+1 > MaxJoinTables {
		return JoinSpec{}, badJoin("too many tables: %d (max %d)", len(w.Joins)+1, MaxJoinTables)
	}
	schema, err := optionalSchema(w.Schema, "join")
	if err != nil {
		return JoinSpec{}, err
	}
	spec := JoinSpec{Table: *w.Table, Schema: schema}
	for i, e := range w.Joins {
		position := i + 1
		if e.Type == nil || e.Table == nil {
			return JoinSpec{}, badJoin("join %d needs type and table", position)
		}
		entrySchema, err := optionalSchema(e.Schema, fmt.Sprintf("join %d", position))
		if err != nil {
			return JoinSpec{}, err
		}
		entry := JoinEntry{Table: *e.Table, Schema: entrySchema}
		switch *e.Type {
		case "inner":
		case "left":
			entry.Left = true
		default:
			return JoinSpec{}, badJoin("join %d: type must be \"inner\" or \"left\", got %q", position, *e.Type)
		}
		if len(e.On) == 0 || len(e.On) > MaxJoinPairs {
			return JoinSpec{}, badJoin("join %d: on needs 1 to %d pairs, got %d", position, MaxJoinPairs, len(e.On))
		}
		for _, p := range e.On {
			if p.Op == nil || p.Right == nil {
				return JoinSpec{}, badJoin("join %d: on pair needs left, op and right", position)
			}
			if pairOps[*p.Op] == "" {
				return JoinSpec{}, badJoin("join %d: op must be =, !=, <, <=, > or >=, got %q", position, *p.Op)
			}
			left, err := p.Left.toPos(fmt.Sprintf("join %d: on.left", position))
			if err != nil {
				return JoinSpec{}, err
			}
			if left.Join >= position {
				return JoinSpec{}, badJoin("join %d: on.left refers to position %d, which is not an earlier table", position, left.Join)
			}
			entry.On = append(entry.On, OnPair{Left: left, Op: *p.Op, Right: *p.Right})
		}
		spec.Joins = append(spec.Joins, entry)
	}
	if w.Columns != nil {
		if len(*w.Columns) == 0 {
			return JoinSpec{}, badJoin("columns must not be empty when present")
		}
		seen := map[ColumnPos]bool{}
		for _, c := range *w.Columns {
			pos, err := c.toPos("columns")
			if err != nil {
				return JoinSpec{}, err
			}
			if seen[pos] {
				return JoinSpec{}, badJoin("columns lists (%d, %q) twice", pos.Join, pos.Column)
			}
			seen[pos] = true
			spec.Columns = append(spec.Columns, pos)
		}
	}
	return spec, nil
}

// columnClass is the kind of value a column holds (spec/protocol.md §5.4.1).
type columnClass string

const (
	classNumber   columnClass = "number"
	classFloat    columnClass = "float"
	classText     columnClass = "text"
	classUUID     columnClass = "uuid"
	classBoolean  columnClass = "boolean"
	classTemporal columnClass = "temporal"
	classTime     columnClass = "time"
	classBinary   columnClass = "binary"
	classEnum     columnClass = "enum"
	classJSON     columnClass = "json"
	classArray    columnClass = "array"
	// classUntyped is a SQLite column with no declared type.
	classUntyped columnClass = "untyped"
	classOther   columnClass = "other"
)

// comparison is what a filter compares with a value (spec/protocol.md
// §5.4.2): the column itself, so its index serves and the database decides,
// or its text.
type comparison int

const (
	compareNative comparison = iota
	// compareTextEquality: =, != and IN compare the text, since the type has no
	// =, or none that takes the text the grid shows.
	compareTextEquality
	// compareQuotedTextEquality is compareTextEquality where a value is quoted.
	compareQuotedTextEquality
	// compareText: every op compares the text, since the role may not name the
	// type in a cast.
	compareText
)

// cellRender is how a column is read as text (spec/protocol.md §5.4.3); each
// dialect spells every value.
type cellRender int

const (
	renderCast cellRender = iota // the dialect's plain cast to text
	// renderWKT is MySQL/MariaDB geometry: WKT, prefixed SRID=n; when the SRID isn't 0.
	renderWKT
	renderMariaDBVector // MariaDB vector, which CAST refuses
	renderMySQLVector   // MySQL 9 vector
	// renderMySQLFloat is MySQL FLOAT/DOUBLE, whose plain cast MySQL sizes too
	// short for the digits it prints, so a plan that buffers the text cuts it.
	renderMySQLFloat
	// renderHex is MySQL/MariaDB and SQLite bytes: \x and lowercase hex
	// digits, as Postgres prints bytea.
	renderHex
)

// renderMySQLBits is a MySQL/MariaDB BIT(n) column: its n binary digits.
// Negative, so it is none of the constants above.
func renderMySQLBits(n int) cellRender { return cellRender(-n) }

// ordersByText reports a render whose raw column MySQL 9 won't sort or
// group, so sort and value counts use its text.
func (r cellRender) ordersByText() bool {
	return r == renderMariaDBVector || r == renderMySQLVector
}

// orderExpr is the expression a column sorts and groups by.
func orderExpr(d joinDialect, expr string, r cellRender) string {
	if r.ordersByText() {
		return d.render(expr, r)
	}
	return expr
}

// sortPrefixChars is how much of a sortsByPrefix column a sort compares.
// InnoDB's longest index prefix is 3072 bytes, so a unique prefix key stays unique.
const sortPrefixChars = 3072

// sortExpr is the expression a column sorts by: orderExpr, cut to its first
// sortPrefixChars characters where the column sortsByPrefix.
func sortExpr(d joinDialect, expr string, c colMeta) string {
	expr = orderExpr(d, expr, c.render)
	if c.sortsByPrefix {
		return fmt.Sprintf("LEFT(%s, %d)", expr, sortPrefixChars)
	}
	return expr
}

// colMeta is one column as the live catalog reports it.
type colMeta struct {
	name       string
	typeName   string
	class      columnClass
	render     cellRender
	comparison comparison
	// nativeLike: LIKE and ILIKE match the column itself rather than its text.
	nativeLike bool
	// cast is the type a compared value is converted to: on Postgres the
	// column's own, quoted from the catalog, and on MySQL FLOAT or JSON. ""
	// binds the value as it was typed.
	cast string
	// splitsLists: IN is written as an = for each value.
	splitsLists bool
	// castsLists: quoted text in an IN of several values is CAST(… AS CHAR).
	castsLists bool
	// textTies: value counts break ties by the text, since the type has no order.
	textTies   bool
	collation  *string // the column's own, where the catalog reports one
	key        KeyKind
	references *ColumnRef
	comment    string
	// sortsByPrefix: MySQL compares a whole text or blob when sorting, and
	// fails (error 1038) once one value outgrows the sort buffer.
	sortsByPrefix bool
}

func (c colMeta) columnInfo() ColumnInfo {
	return ColumnInfo{
		Name: c.name, Type: c.typeName, Class: string(c.class),
		Key: c.key, References: c.references, Comment: c.comment,
	}
}

// comparesNatively reports whether op tests the column itself against items,
// not its text.
func (c colMeta) comparesNatively(op string, items []FilterLiteral) bool {
	equality := op == "=" || op == "!=" || op == "IN"
	switch {
	case !opTakesValue(op):
		return true
	case opIsPattern(op):
		return c.nativeLike
	}
	switch c.comparison {
	case compareTextEquality:
		return !equality
	case compareQuotedTextEquality:
		quoted := func(v FilterLiteral) bool { return v.Kind == LiteralText }
		return !equality || !slices.ContainsFunc(items, quoted)
	case compareText:
		return false
	}
	return true
}

type tableMeta struct {
	// schema is the catalog-checked schema the table is spliced under; ""
	// on SQLite, which has none above the database.
	schema  string
	name    string
	columns []colMeta
	// orderKeys index columns that break ties after sort (spec/protocol.md
	// §5.4); built by tieBreakKeys.
	orderKeys []int
}

// uniqueKey is a unique key a backend's catalog reports for one table.
// Backends pass a unique index only when its key columns are plain (no
// expression), it is not partial, and every key column is NOT NULL.
type uniqueKey struct {
	name    string
	primary bool
	columns []string
}

// tieBreakKeys returns the primary key's column indexes in key order, else
// those of the unique key with the fewest columns (then the lowest name). A
// key with a column the role cannot see is skipped; none left means no
// tie-break.
func tieBreakKeys(columns []colMeta, keys []uniqueKey) []int {
	var best []int
	var bestKey *uniqueKey
	for k := range keys {
		key := &keys[k]
		idx := make([]int, 0, len(key.columns))
		for _, name := range key.columns {
			i := slices.IndexFunc(columns, func(c colMeta) bool { return c.name == name })
			if i < 0 {
				idx = nil
				break
			}
			idx = append(idx, i)
		}
		if len(idx) == 0 {
			continue
		}
		if bestKey == nil || betterKey(key, len(idx), bestKey, len(best)) {
			best, bestKey = idx, key
		}
	}
	return best
}

// primaryKeyIsPartial reports whether some column of the primary key is not
// among columns, the ones the role can read. The rest of the key isn't unique,
// so none of it may be reported as the key.
func primaryKeyIsPartial(columns []colMeta, keys []uniqueKey) bool {
	for _, key := range keys {
		if !key.primary {
			continue
		}
		for _, name := range key.columns {
			if !slices.ContainsFunc(columns, func(c colMeta) bool { return c.name == name }) {
				return true
			}
		}
	}
	return false
}

// keyPart is one key column of a candidate unique key; usable is false when
// the part rules the whole key out (an expression, or a nullable column).
type keyPart struct {
	index   string
	primary bool
	column  string
	usable  bool
}

// groupUniqueKeys folds parts, ordered by index and then key position, into
// keys, dropping a key with any unusable part.
func groupUniqueKeys(parts []keyPart) []uniqueKey {
	unusable := map[string]bool{}
	keys := make([]uniqueKey, len(parts))
	for i, p := range parts {
		unusable[p.index] = unusable[p.index] || !p.usable
		keys[i] = uniqueKey{name: p.index, primary: p.primary, columns: []string{p.column}}
	}
	keys = mergeRuns(keys,
		func(a, b uniqueKey) bool { return a.name == b.name },
		func(last *uniqueKey, b uniqueKey) { last.columns = append(last.columns, b.columns...) })
	out := keys[:0]
	for _, k := range keys {
		if !unusable[k.name] {
			out = append(out, k)
		}
	}
	return out
}

// resortClause renders " order by" over n terms in the order orderByClause
// gave them, the first being the sort when sorted; term renders each.
func resortClause(sorted bool, n int, descending bool, term func(int) string) string {
	indexes := make([]int, n)
	for j := range indexes {
		indexes[j] = j
	}
	var first *int
	if sorted && n > 0 {
		first = &indexes[0]
	}
	return orderByClause(first, indexes, descending, term)
}

// derivedTerm renders column k<j> of the derived table alias.
func derivedTerm(alias string) func(int) string {
	return func(j int) string { return fmt.Sprintf("%s.k%d", alias, j) }
}

func betterKey(a *uniqueKey, aLen int, b *uniqueKey, bLen int) bool {
	if a.primary != b.primary {
		return a.primary
	}
	if aLen != bLen {
		return aLen < bLen
	}
	return a.name < b.name
}

// orderByClause renders " order by <sort>, <keys…>" with a key equal to sort
// left out, every term in one direction (asc when there is no sort); "" when
// there is nothing to order by.
func orderByClause[T comparable](sort *T, keys []T, descending bool, render func(T) string) string {
	dir := "asc"
	if descending && sort != nil {
		dir = "desc"
	}
	terms := orderTerms(sort, keys)
	if len(terms) == 0 {
		return ""
	}
	parts := make([]string, len(terms))
	for i, t := range terms {
		parts[i] = render(t) + " " + dir
	}
	return " order by " + strings.Join(parts, ", ")
}

// orderTerms is sort, then each key other than sort: the terms orderByClause writes.
func orderTerms[T comparable](sort *T, keys []T) []T {
	var terms []T
	if sort != nil {
		terms = append(terms, *sort)
	}
	for _, k := range keys {
		if sort == nil || k != *sort {
			terms = append(terms, k)
		}
	}
	return terms
}

func (t tableMeta) columnNames() []string {
	out := make([]string, len(t.columns))
	for i, c := range t.columns {
		out[i] = c.name
	}
	return out
}

func (t tableMeta) columnInfos() []ColumnInfo {
	out := make([]ColumnInfo, len(t.columns))
	for i, c := range t.columns {
		out[i] = c.columnInfo()
	}
	return out
}

func (t tableMeta) index(column string) (int, error) {
	for i, c := range t.columns {
		if c.name == column {
			return i, nil
		}
	}
	return 0, &NotAllowedError{Kind: NotAllowedColumn, What: fmt.Sprintf("column %q", column)}
}

// joinIndex is index for a name inside the join value, where a miss is a bad join.
func (t tableMeta) joinIndex(column string) (int, error) {
	i, err := t.index(column)
	if err != nil {
		return 0, badJoin("%s has no column %q", t.name, column)
	}
	return i, nil
}

// JoinColumnInfo is one response column of GET /api/tables/join.
type JoinColumnInfo struct {
	Name       string     `json:"name"`
	Type       string     `json:"type"`
	Join       int        `json:"join"`
	Table      string     `json:"table"`
	Schema     string     `json:"schema,omitempty"`
	Column     string     `json:"column"`
	Class      string     `json:"class"`
	Key        KeyKind    `json:"key,omitempty"`
	References *ColumnRef `json:"references,omitempty"`
	Comment    string     `json:"comment,omitempty"`
}

// JoinData is the response body of GET /api/tables/join (§5.11.4).
type JoinData struct {
	Columns  []JoinColumnInfo     `json:"columns"`
	Rows     []map[string]*string `json:"rows"`
	HasMore  bool                 `json:"has_more"`
	Warnings *Warnings            `json:"warnings,omitempty"`
}

// JoinOpts parameterizes GET /api/tables/join besides the join object.
type JoinOpts struct {
	Limit      int64
	Offset     int64
	Sort       *string
	SortJoin   *int
	Descending bool
	Filter     []Condition
}

// resolvedCondition is a condition with its table and column found, or a
// group (cond.IsGroup) of them.
type resolvedCondition struct {
	cond Condition
	pos  int
	col  int
	// rhs is a value_column's {position, column index}.
	rhs   *[2]int
	group []resolvedCondition
}

type joinOn struct {
	leftPos, leftCol int
	op               string
	rightCol         int
}

// joinPlan is a request resolved against the catalog. Everything that
// reaches SQL text in buildJoinSelect comes from tables, never the request.
type joinPlan struct {
	tables     []tableMeta
	left       []bool
	ons        [][]joinOn
	selection  [][2]int // (position, column index)
	labels     []string
	filter     []resolvedCondition
	sort       *[2]int
	descending bool
}

// compares reports whether the statement holds a comparison from the request.
func (p *joinPlan) compares() bool { return len(p.ons) > 0 || len(p.filter) > 0 }

// resolveOperand finds a condition's value_column at its position.
func resolveOperand(at string, tables []tableMeta, v *ColumnOperand) (*[2]int, error) {
	pos := 0
	if v.Join != nil {
		pos = *v.Join
	}
	if pos < 0 || pos >= len(tables) {
		return nil, filterErr("condition %s: value_column join position %d is not in the join", at, pos)
	}
	col, err := tables[pos].index(*v.Column)
	if err != nil {
		return nil, err
	}
	return &[2]int{pos, col}, nil
}

// assignJoinLabels: a column keeps its own name when that is unique among
// the returned columns, otherwise it becomes name_join; a numeric suffix
// breaks any remaining tie.
func assignJoinLabels(names []string, joins []int) []string {
	counts := map[string]int{}
	for _, n := range names {
		counts[n]++
	}
	used := map[string]bool{}
	for _, n := range names {
		if counts[n] == 1 {
			used[n] = true
		}
	}
	labels := make([]string, len(names))
	for i, n := range names {
		if counts[n] == 1 {
			labels[i] = n
			continue
		}
		base := fmt.Sprintf("%s_%d", n, joins[i])
		label := base
		for k := 2; used[label]; k++ {
			label = fmt.Sprintf("%s_%d", base, k)
		}
		used[label] = true
		labels[i] = label
	}
	return labels
}

// planJoin resolves a request against the catalog; tables[i] is the
// metadata of position i.
func planJoin(spec JoinSpec, tables []tableMeta, opts JoinOpts) (*joinPlan, error) {
	p := &joinPlan{tables: tables, descending: opts.Descending}
	for i, entry := range spec.Joins {
		position := i + 1
		p.left = append(p.left, entry.Left)
		var ons []joinOn
		for _, pair := range entry.On {
			lc, err := tables[pair.Left.Join].joinIndex(pair.Left.Column)
			if err != nil {
				return nil, err
			}
			rc, err := tables[position].joinIndex(pair.Right)
			if err != nil {
				return nil, err
			}
			ons = append(ons, joinOn{leftPos: pair.Left.Join, leftCol: lc, op: pair.Op, rightCol: rc})
		}
		p.ons = append(p.ons, ons)
	}

	if spec.Columns != nil {
		for _, c := range spec.Columns {
			if c.Join >= len(tables) {
				return nil, badJoin("columns: position %d is not in the join", c.Join)
			}
			idx, err := tables[c.Join].joinIndex(c.Column)
			if err != nil {
				return nil, err
			}
			p.selection = append(p.selection, [2]int{c.Join, idx})
		}
	} else {
		for pos, t := range tables {
			for col := range t.columns {
				p.selection = append(p.selection, [2]int{pos, col})
			}
		}
	}
	names := make([]string, len(p.selection))
	joins := make([]int, len(p.selection))
	for i, s := range p.selection {
		names[i] = tables[s[0]].columns[s[1]].name
		joins[i] = s[0]
	}
	p.labels = assignJoinLabels(names, joins)

	// Defends the SQL boundary when a caller bypasses ParseFilter.
	if err := checkConditions(opts.Filter, true); err != nil {
		return nil, err
	}
	var resolve func(items []Condition, prefix string) ([]resolvedCondition, error)
	resolve = func(items []Condition, prefix string) ([]resolvedCondition, error) {
		out := make([]resolvedCondition, 0, len(items))
		for i, c := range items {
			at := position(prefix, i)
			if c.IsGroup() {
				group, err := resolve(c.Group, at)
				if err != nil {
					return nil, err
				}
				out = append(out, resolvedCondition{cond: c, group: group})
				continue
			}
			pos := 0
			if c.Join != nil {
				pos = *c.Join
			}
			if pos < 0 || pos >= len(tables) {
				return nil, filterErr("condition %s: join position %d is not in the join", at, pos)
			}
			col, err := tables[pos].index(c.Column)
			if err != nil {
				return nil, err
			}
			var rhs *[2]int
			if c.ValueColumn != nil {
				if rhs, err = resolveOperand(at, tables, c.ValueColumn); err != nil {
					return nil, err
				}
			}
			out = append(out, resolvedCondition{cond: c, pos: pos, col: col, rhs: rhs})
		}
		return out, nil
	}
	filter, err := resolve(opts.Filter, "")
	if err != nil {
		return nil, err
	}
	p.filter = filter

	switch {
	case opts.Sort == nil && opts.SortJoin != nil:
		return nil, &BadParamError{Reason: "sort_join needs sort"}
	case opts.Sort != nil:
		pos := 0
		if opts.SortJoin != nil {
			pos = *opts.SortJoin
		}
		if pos < 0 || pos >= len(tables) {
			return nil, &BadParamError{Reason: fmt.Sprintf("sort_join: position %d is not in the join", pos)}
		}
		idx, err := tables[pos].index(*opts.Sort)
		if err != nil {
			return nil, err
		}
		p.sort = &[2]int{pos, idx}
	}
	return p, nil
}

// planTable plans a table page as a join of one table, so buildJoinSelect
// cuts and renders both pages.
func planTable(meta tableMeta, opts QueryOpts) (*joinPlan, error) {
	return planJoin(JoinSpec{Table: meta.name}, []tableMeta{meta}, JoinOpts{
		Limit: opts.Limit, Offset: opts.Offset, Sort: opts.Sort,
		Descending: opts.Descending, Filter: opts.Filter,
	})
}

type ilikeStyle int

const (
	ilikeNative ilikeStyle = iota
	ilikeLike
	ilikeLoweredLike
)

// joinDialect is how a backend spells the pieces that differ between engines.
type joinDialect struct {
	quote func(string) string
	// render is the expression reading a column as text.
	render func(expr string, r cellRender) string
	// value binds a value compared with the column itself, and returns the SQL
	// that converts it to what the column's type compares with. The value is
	// converted, never the column, so an index still serves.
	value    func(col colMeta, v FilterLiteral, bind func(any) string) string
	numbered bool // $n placeholders (Postgres) instead of ?
	// The catalog tells a column's collation. Without it, two text columns can
	// compare under one that the key's own index does not have.
	reportsCollations bool
	ilike             ilikeStyle
	// likeEscape is appended to every LIKE, so \ escapes %, _ and itself
	// (spec/protocol.md §5.4.2): SQLite has no default escape character.
	likeEscape string
	// jsonText renders the text at a validated path inside a JSON column;
	// bind records each value and returns its placeholder.
	jsonText func(expr string, path []PathStep, bind func(any) string) string
	// jsonValue is jsonText for the JSON value itself, as the SQL before and
	// after a comparison with it: before = 5 after is NULL for a JSON null.
	jsonValue func(expr string, path []PathStep, bind func(any) string) (before, after string)
	// jsonLiteral binds a number or a boolean to compare with a jsonValue.
	jsonLiteral func(v FilterLiteral, bind func(any) string) string
	// valueCounts renders the value-counts statement without its leading
	// select (spec/protocol.md §5.13), given the group expression, the
	// expression ties sort by where it is not the group (else ""), the
	// rendering of the subquery's group column g.k, and the "from … [where …]"
	// it groups. Columns: the rendering, its count, the group count and the row
	// total.
	valueCounts func(group, tie, value, fromWhere string) string
	page        pageShape
}

// pageShape is how a page is cut and rendered.
type pageShape int

const (
	// pagePlain renders, sorts and cuts in one select.
	pagePlain pageShape = iota
	// pageRenderAfterLimit: Postgres renders the select list below a sort, on
	// every row, so the page is cut from raw columns first and only its rows
	// are rendered.
	pageRenderAfterLimit
	// pageKeyFirst: MySQL sorts whole rows, wide columns included, so the page
	// is cut from each table's unique key and the sort terms, and its rows are
	// read back by key.
	pageKeyFirst
)

// jsonPathString is $."key"[0]… for MySQL and SQLite, bound as one
// parameter; safe unescaped only because checkPath refuses ", \ and control
// characters in keys. A step that is itself a path ($, $.a[0], $[0]) continues
// this one, and any other key is quoted, $price included.
func jsonPathString(path []PathStep) string {
	var b strings.Builder
	b.WriteString("$")
	for _, s := range path {
		rest, isPath := strings.CutPrefix(s.Key, "$")
		switch {
		case s.IsIndex:
			fmt.Fprintf(&b, "[%d]", s.Index)
		case isPath && (rest == "" || rest[0] == '.' || rest[0] == '['):
			b.WriteString(rest)
		default:
			b.WriteString(`."` + s.Key + `"`)
		}
	}
	return b.String()
}

// filterTerm is one condition with its column resolved; expr is the column
// as SQL. A group (cond.IsGroup) holds its items in group instead.
type filterTerm struct {
	cond Condition
	expr string
	col  colMeta
	// rhs is a value_column as SQL, or "".
	rhs   string
	group []filterTerm
}

// filterSQL joins the items by their logic, without "where", and returns
// the values in placeholder order, each a string, []byte, int64 or float64.
// Numbered placeholders start at firstParam.
func filterSQL(terms []filterTerm, d joinDialect, firstParam int) (string, []any) {
	var values []any
	next := firstParam
	bind := func(v any) string {
		values = append(values, v)
		if !d.numbered {
			return "?"
		}
		next++
		return fmt.Sprintf("$%d", next-1)
	}
	return itemsSQL(terms, d, bind), values
}

// itemsSQL renders one array of items, a group's in parentheses, each
// wrapped and joined by its logic.
func itemsSQL(terms []filterTerm, d joinDialect, bind func(any) string) string {
	var clause strings.Builder
	for i, t := range terms {
		c := t.cond
		var inner string
		if c.IsGroup() {
			inner = itemsSQL(t.group, d, bind)
		} else {
			inner = termSQL(t, d, bind)
		}
		if i > 0 {
			if c.Logic != nil && *c.Logic == "OR" {
				clause.WriteString(" OR ")
			} else {
				clause.WriteString(" AND ")
			}
		}
		if c.Not {
			clause.WriteString("(NOT (" + inner + "))")
		} else {
			clause.WriteString("(" + inner + ")")
		}
	}
	return clause.String()
}

// termSQL renders one condition, before any NOT.
func termSQL(t filterTerm, d joinDialect, bind func(any) string) string {
	c := t.cond
	if t.rhs != "" {
		return t.expr + " " + opSQL(c.Op) + " " + t.rhs
	}
	var items []FilterLiteral
	if c.Value != nil {
		items = c.Value.Items
	}
	if c.Path != nil {
		return jsonTermSQL(t, items, d, bind)
	}
	native := t.col.comparesNatively(c.Op, items)
	lhs := t.expr
	if !native {
		lhs = d.render(t.expr, t.col.render)
	}
	values := make([]string, len(items))
	for i, v := range items {
		if c.Op == "IN" && t.col.castsLists && len(items) > 1 && v.Kind == LiteralText {
			values[i] = "CAST(" + d.value(t.col, v, bind) + " AS CHAR)"
		} else if native && !opIsPattern(c.Op) {
			values[i] = d.value(t.col, v, bind)
		} else {
			values[i] = bind(v.Text)
		}
	}
	switch {
	case c.Op == "BETWEEN" && native && t.col.class == classJSON:
		// MySQL has no BETWEEN for JSON (warning 1235) and misses rows in the range.
		return fmt.Sprintf("%s >= %s AND %s <= %s", lhs, values[0], lhs, values[1])
	case c.Op == "IN" && t.col.splitsLists:
		for i, v := range values {
			values[i] = lhs + " = " + v
		}
		return strings.Join(values, " OR ")
	}
	return compareSQL(lhs, c.Op, values, d)
}

// jsonTermSQL renders a condition on the value at a path: quoted text compares
// with its text, a number or a boolean with the JSON value itself. One
// comparison takes one kind, so a list of several becomes one for each.
func jsonTermSQL(t filterTerm, items []FilterLiteral, d joinDialect, bind func(any) string) string {
	compare := func(op string, items ...FilterLiteral) string {
		values := make([]string, len(items))
		if len(items) == 0 || items[0].Kind == LiteralText {
			lhs := d.jsonText(t.expr, t.cond.Path, bind)
			for i, v := range items {
				values[i] = bind(v.Text)
			}
			return compareSQL(lhs, op, values, d)
		}
		before, after := d.jsonValue(t.expr, t.cond.Path, bind)
		for i, v := range items {
			values[i] = d.jsonLiteral(v, bind)
		}
		return compareSQL(before, op, values, d) + after
	}
	switch t.cond.Op {
	case "BETWEEN":
		if items[0].Kind != LiteralText || items[1].Kind != LiteralText {
			return compare(">=", items[0]) + " AND " + compare("<=", items[1])
		}
	case "IN":
		var parts []string
		for _, kind := range literalKinds(items) {
			parts = append(parts, compare("IN", kind...))
		}
		return strings.Join(parts, " OR ")
	}
	return compare(t.cond.Op, items...)
}

// literalKinds splits items by kind, in the order each kind first appears.
func literalKinds(items []FilterLiteral) [][]FilterLiteral {
	var kinds [][]FilterLiteral
	for _, v := range items {
		i := slices.IndexFunc(kinds, func(k []FilterLiteral) bool { return k[0].Kind == v.Kind })
		if i < 0 {
			kinds = append(kinds, []FilterLiteral{v})
		} else {
			kinds[i] = append(kinds[i], v)
		}
	}
	return kinds
}

// compareSQL is lhs op values, with the values already bound.
func compareSQL(lhs, op string, values []string, d joinDialect) string {
	switch op {
	case "IS NULL", "IS NOT NULL":
		return lhs + " " + opSQL(op)
	case "IN":
		return fmt.Sprintf("%s IN (%s)", lhs, strings.Join(values, ", "))
	case "BETWEEN":
		return fmt.Sprintf("%s BETWEEN %s AND %s", lhs, values[0], values[1])
	case "ILIKE":
		switch d.ilike {
		case ilikeNative:
			return fmt.Sprintf("%s ILIKE %s", lhs, values[0])
		case ilikeLoweredLike:
			return fmt.Sprintf("LOWER(%s) LIKE LOWER(%s)%s", lhs, values[0], d.likeEscape)
		}
		return fmt.Sprintf("%s LIKE %s%s", lhs, values[0], d.likeEscape)
	case "LIKE":
		return fmt.Sprintf("%s LIKE %s%s", lhs, values[0], d.likeEscape)
	}
	return fmt.Sprintf("%s %s %s", lhs, opSQL(op), values[0])
}

const (
	// pageFirstParam: numbered placeholders of a page statement start after
	// limit and offset.
	pageFirstParam = 3
	// countFirstParam: a count statement binds only filter values.
	countFirstParam = 1
)

// tableWhereClause renders a single-table " where …" ("" without
// conditions) and its values, with each condition's column checked against
// the live catalog's columns (spec/protocol.md §5.4.2). firstParam is
// pageFirstParam or countFirstParam.
func tableWhereClause(conditions []Condition, table tableMeta, d joinDialect, firstParam int) (string, []any, error) {
	// Defends the SQL boundary when a caller bypasses ParseFilter.
	if err := checkConditions(conditions, true); err != nil {
		return "", nil, err
	}
	var resolve func(items []Condition, prefix string) ([]filterTerm, error)
	resolve = func(items []Condition, prefix string) ([]filterTerm, error) {
		terms := make([]filterTerm, 0, len(items))
		for i, c := range items {
			at := position(prefix, i)
			if c.IsGroup() {
				group, err := resolve(c.Group, at)
				if err != nil {
					return nil, err
				}
				terms = append(terms, filterTerm{cond: c, group: group})
				continue
			}
			idx, err := table.index(c.Column)
			if err != nil {
				return nil, err
			}
			col := table.columns[idx]
			rhs := ""
			if c.ValueColumn != nil {
				operand, err := resolveOperand(at, []tableMeta{table}, c.ValueColumn)
				if err != nil {
					return nil, err
				}
				rhs = d.quote(table.columns[operand[1]].name)
			}
			terms = append(terms, filterTerm{cond: c, expr: d.quote(col.name), col: col, rhs: rhs})
		}
		return terms, nil
	}
	terms, err := resolve(conditions, "")
	if err != nil {
		return "", nil, err
	}
	clause, values := filterSQL(terms, d, firstParam)
	if clause == "" {
		return "", values, nil
	}
	return " where " + clause, values, nil
}

// buildJoinSelect renders "<select list> from … limit … offset …" (no
// leading select, so MySQL can wrap it in its timeout hint) and the filter
// values in placeholder order. Numbered dialects reserve $1/$2 for limit and
// offset; others bind filter values first, then limit, then offset. A page
// cut before it is rendered is a subquery s of order terms k<n>, sorted again
// outside it (pageShape).
func buildJoinSelect(p *joinPlan, d joinDialect) (string, []any) {
	limit := " limit ? offset ?"
	if d.numbered {
		limit = " limit $1 offset $2"
	}
	fromWhere, values := joinFromWhere(p, d, pageFirstParam)
	keys := joinOrderKeys(p.tables, p.ons, d)
	orderClause := orderByClause(p.sort, keys, p.descending, func(k [2]int) string { return planOrderExpr(p, d, k) })
	terms := orderTerms(p.sort, keys)
	switch d.page {
	case pageRenderAfterLimit:
		inner := make([]string, 0, len(p.selection)+len(terms))
		for i, s := range p.selection {
			inner = append(inner, fmt.Sprintf("%s as c%d", joinAlias(p, d, s[0], s[1]), i))
		}
		inner = append(inner, termList(p, d, terms)...)
		return fmt.Sprintf("%s from (select %s %s%s%s) s%s", selectList(p, d, "s"), strings.Join(inner, ", "),
			fromWhere, orderClause, limit, resortClause(p.sort != nil, len(terms), p.descending, derivedTerm("s"))), values
	case pageKeyFirst:
		if sql, ok := keyFirstSelect(p, d, terms, fromWhere, orderClause, limit); ok {
			return sql, values
		}
	}
	return selectList(p, d, "") + " " + fromWhere + orderClause + limit, values
}

// selectList renders the selection as "… as c<i>": from the joined tables,
// or from the subquery that selected each raw column as c<i>.
func selectList(p *joinPlan, d joinDialect, subquery string) string {
	parts := make([]string, len(p.selection))
	for i, s := range p.selection {
		expr := joinAlias(p, d, s[0], s[1])
		if subquery != "" {
			expr = fmt.Sprintf("%s.c%d", subquery, i)
		}
		parts[i] = fmt.Sprintf("%s as c%d", d.render(expr, p.tables[s[0]].columns[s[1]].render), i)
	}
	return strings.Join(parts, ", ")
}

// termList renders each order term as "… as k<j>".
func termList(p *joinPlan, d joinDialect, terms [][2]int) []string {
	out := make([]string, len(terms))
	for j, t := range terms {
		out[j] = fmt.Sprintf("%s as k%d", planOrderExpr(p, d, t), j)
	}
	return out
}

func planOrderExpr(p *joinPlan, d joinDialect, k [2]int) string {
	return sortExpr(d, joinAlias(p, d, k[0], k[1]), p.tables[k[0]].columns[k[1]])
}

// keyFirstSelect is the page cut from each selected table's unique key and
// the sort terms, then each table read back by key and the page sorted again;
// ok is false when a selected table has no key to read it back by.
func keyFirstSelect(p *joinPlan, d joinDialect, terms [][2]int, fromWhere, orderClause, limit string) (string, bool) {
	var readBack []int
	for _, s := range p.selection {
		if !slices.Contains(readBack, s[0]) {
			readBack = append(readBack, s[0])
		}
	}
	slices.Sort(readBack)
	for _, pos := range readBack {
		if len(p.tables[pos].orderKeys) == 0 {
			return "", false
		}
	}
	var inner []string
	var joins strings.Builder
	for _, pos := range readBack {
		keys := p.tables[pos].orderKeys
		on := make([]string, len(keys))
		for i, c := range keys {
			inner = append(inner, fmt.Sprintf("%s as r%d_%d", joinAlias(p, d, pos, c), pos, i))
			on[i] = fmt.Sprintf("%s = s.r%d_%d", joinAlias(p, d, pos, c), pos, i)
		}
		joins.WriteString(fmt.Sprintf(" left join %s on %s", fromItem(p, d, pos), strings.Join(on, " and ")))
	}
	inner = append(inner, termList(p, d, terms)...)
	return fmt.Sprintf("%s from (select %s %s%s%s) s%s%s", selectList(p, d, ""), strings.Join(inner, ", "),
		fromWhere, orderClause, limit, joins.String(),
		resortClause(p.sort != nil, len(terms), p.descending, derivedTerm("s"))), true
}

// buildJoinCount renders "count(*) from …" (no leading select, as
// buildJoinSelect) over the same joins and filter, and the filter values in
// placeholder order (spec/protocol.md §5.12.2).
func buildJoinCount(p *joinPlan, d joinDialect) (string, []any) {
	fromWhere, values := joinFromWhere(p, d, countFirstParam)
	return "count(*) " + fromWhere, values
}

// valueCountsLimit is the most groups a value-counts response holds
// (spec/protocol.md §5.13.1).
const valueCountsLimit = 25

// buildTableValueCounts renders the value-counts statement over one table's
// rows (no leading select, as buildJoinCount); from is the table's quoted
// name, and column is checked against table like a filter column.
func buildTableValueCounts(table tableMeta, from, column string, conditions []Condition, d joinDialect) (string, []any, error) {
	idx, err := table.index(column)
	if err != nil {
		return "", nil, err
	}
	whereClause, values, err := tableWhereClause(conditions, table, d, countFirstParam)
	if err != nil {
		return "", nil, err
	}
	col := table.columns[idx]
	return valueCountsSQL(d, col, d.quote(col.name), "from "+from+whereClause), values, nil
}

// valueCountsSQL is one column's value-counts statement: grouped, ordered and
// cut on the column itself, and only the returned groups rendered
// (spec/protocol.md §5.13.1).
func valueCountsSQL(d joinDialect, col colMeta, expr, fromWhere string) string {
	tie := ""
	switch {
	case col.textTies:
		tie = d.render(expr, col.render)
	case col.sortsByPrefix:
		tie = sortExpr(d, expr, col)
	}
	value := "g.k"
	if !col.render.ordersByText() {
		value = d.render("g.k", col.render)
	}
	return d.valueCounts(orderExpr(d, expr, col.render), tie, value, fromWhere)
}

// buildJoinValueCounts renders the value-counts statement over a join's
// rows, grouped by column of the table at pos (spec/protocol.md §5.13.2).
func buildJoinValueCounts(p *joinPlan, d joinDialect, pos int, column string) (string, []any, error) {
	if pos < 0 || pos >= len(p.tables) {
		return "", nil, &BadParamError{Reason: fmt.Sprintf("column_join: position %d is not in the join", pos)}
	}
	idx, err := p.tables[pos].index(column)
	if err != nil {
		return "", nil, err
	}
	fromWhere, values := joinFromWhere(p, d, countFirstParam)
	return valueCountsSQL(d, p.tables[pos].columns[idx], joinAlias(p, d, pos, idx), fromWhere), values, nil
}

func joinAlias(p *joinPlan, d joinDialect, pos, col int) string {
	return fmt.Sprintf("t%d.%s", pos, d.quote(p.tables[pos].columns[col].name))
}

// fromItem renders the table at pos as a from item, aliased t<pos>.
func fromItem(p *joinPlan, d joinDialect, pos int) string {
	t := p.tables[pos]
	if t.schema != "" {
		return fmt.Sprintf("%s.%s t%d", d.quote(t.schema), d.quote(t.name), pos)
	}
	return fmt.Sprintf("%s t%d", d.quote(t.name), pos)
}

// joinFromWhere renders "from … [join … on …]… [where …]", shared by the
// page and the count.
func joinFromWhere(p *joinPlan, d joinDialect, firstParam int) (string, []any) {
	alias := func(pos, col int) string { return joinAlias(p, d, pos, col) }
	var sb strings.Builder
	sb.WriteString("from " + fromItem(p, d, 0))
	for i, left := range p.left {
		position := i + 1
		kind := "inner join"
		if left {
			kind = "left join"
		}
		conds := make([]string, len(p.ons[i]))
		for k, on := range p.ons[i] {
			conds[k] = fmt.Sprintf("%s %s %s", alias(on.leftPos, on.leftCol), pairOps[on.op], alias(position, on.rightCol))
		}
		sb.WriteString(fmt.Sprintf(" %s %s on %s", kind, fromItem(p, d, position), strings.Join(conds, " and ")))
	}

	var toTerms func(items []resolvedCondition) []filterTerm
	toTerms = func(items []resolvedCondition) []filterTerm {
		terms := make([]filterTerm, len(items))
		for i, rc := range items {
			if rc.cond.IsGroup() {
				terms[i] = filterTerm{cond: rc.cond, group: toTerms(rc.group)}
				continue
			}
			terms[i] = filterTerm{cond: rc.cond, expr: alias(rc.pos, rc.col), col: p.tables[rc.pos].columns[rc.col]}
			if rc.rhs != nil {
				terms[i].rhs = alias(rc.rhs[0], rc.rhs[1])
			}
		}
		return terms
	}
	clause, values := filterSQL(toTerms(p.filter), d, firstParam)
	if clause != "" {
		sb.WriteString(" where " + clause)
	}
	return sb.String(), values
}

// joinOrderKeys returns each table's tie-break key as {position, column},
// in position order. A key whose every column an = pair binds, at the same
// type and collation, to a table already fixed by earlier keys is left out:
// it cannot change the order (spec/protocol.md §5.11.3).
func joinOrderKeys(tables []tableMeta, ons [][]joinOn, d joinDialect) [][2]int {
	fixed := make([]bool, len(tables))
	var keys [][2]int
	for p, t := range tables {
		bound := p > 0 && len(t.orderKeys) > 0
		for _, k := range t.orderKeys {
			if !bound {
				break
			}
			bound = slices.ContainsFunc(ons[p-1], func(on joinOn) bool {
				l, r := tables[on.leftPos].columns[on.leftCol], t.columns[on.rightCol]
				sameColumn := on.leftCol == on.rightCol && tables[on.leftPos].name == t.name
				return on.op == "=" && on.rightCol == k && fixed[on.leftPos] &&
					l.typeName == r.typeName && sameCollation(l.collation, r.collation) &&
					(d.reportsCollations || sameColumn)
			})
		}
		if !bound {
			for _, c := range t.orderKeys {
				keys = append(keys, [2]int{p, c})
			}
		}
		fixed[p] = len(t.orderKeys) > 0
	}
	return keys
}

func sameCollation(a, b *string) bool {
	return (a == nil && b == nil) || (a != nil && b != nil && *a == *b)
}

// columnInfos reports a column's schema only when its table is outside
// requestSchema, the operation's resolved schema.
func (p *joinPlan) columnInfos(requestSchema string) []JoinColumnInfo {
	out := make([]JoinColumnInfo, len(p.selection))
	for i, s := range p.selection {
		t := p.tables[s[0]]
		c := t.columns[s[1]]
		schema := ""
		if t.schema != requestSchema {
			schema = t.schema
		}
		out[i] = JoinColumnInfo{
			Schema: schema,
			Name:   p.labels[i], Type: c.typeName, Join: s[0], Table: t.name, Column: c.name,
			Class: string(c.class),
			Key:   c.key, References: c.references, Comment: c.comment,
		}
	}
	return out
}

// scanJoinPage reads a join query that fetched limit+1 rows and reports
// whether the extra row exists, without decoding it.
func scanJoinPage(rows rowScanner, labels []string, limit int64) ([]map[string]*string, bool, error) {
	out := []map[string]*string{}
	for rows.Next() {
		if int64(len(out)) >= limit {
			return out, true, nil
		}
		row, err := scanLabeledRow(rows, labels)
		if err != nil {
			return nil, false, err
		}
		out = append(out, row)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	return out, false, nil
}

// joinKeyOf merges PK/FK metadata onto a column.
func joinKeyOf(name string, pk map[string]bool, fk map[string]ColumnRef) (KeyKind, *ColumnRef) {
	var ref *ColumnRef
	if r, ok := fk[name]; ok {
		ref = &r
	}
	switch {
	case pk[name]:
		return KeyPK, ref
	case ref != nil:
		return KeyFK, ref
	}
	return "", nil
}
