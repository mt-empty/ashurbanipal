package ashurbanipal

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strconv"
	"strings"
)

// Bounds for GET /api/tables/join (spec/protocol.md §5.11.1).
const (
	MaxJoinTables = 4
	MaxJoinPairs  = 3
)

// BadJoinError is anything wrong with a join value (spec/protocol.md §5.11.1):
// its shape, an unknown table or column, an incompatible pair. The handler
// maps it to 400 invalid_join.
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
// not_readable stays as it is.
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

type OnPair struct {
	Left  ColumnPos
	Right string
}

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
		"on":     keyShape{"left": keyShape{"join": nil, "column": nil}, "right": nil},
	},
	"columns": keyShape{"join": nil, "column": nil},
}

// ParseJoin validates the join object's structure only; names and types are
// checked against the catalog by planJoin.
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
			if p.Right == nil {
				return JoinSpec{}, badJoin("join %d: on pair needs left and right", position)
			}
			left, err := p.Left.toPos(fmt.Sprintf("join %d: on.left", position))
			if err != nil {
				return JoinSpec{}, err
			}
			if left.Join >= position {
				return JoinSpec{}, badJoin("join %d: on.left refers to position %d, which is not an earlier table", position, left.Join)
			}
			entry.On = append(entry.On, OnPair{Left: left, Right: *p.Right})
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

// columnClass is the class of a column type (spec/protocol.md §5.4.1,
// §5.11.2). enumType carries an enumerated type's identity.
//
// The float, json, array and other classes cannot be joined.
type columnClass struct {
	kind     string
	enumType string
}

var (
	classNumber   = columnClass{kind: "number"}
	classText     = columnClass{kind: "text"}
	classUUID     = columnClass{kind: "uuid"}
	classBoolean  = columnClass{kind: "boolean"}
	classTemporal = columnClass{kind: "temporal"}
	classTime     = columnClass{kind: "time"}
	classBinary   = columnClass{kind: "binary"}
	// classUntyped is a SQLite column with no declared type; it pairs only
	// with itself.
	classUntyped = columnClass{kind: "untyped"}
	classFloat   = columnClass{kind: "float"}
	classJSON    = columnClass{kind: "json"}
	classArray   = columnClass{kind: "array"}
	classOther   = columnClass{kind: "other"}
)

func (c columnClass) joinable() bool {
	switch c {
	case classFloat, classJSON, classArray, classOther:
		return false
	}
	return true
}

// comparesWith reports whether a filter may compare a column of class c with
// one of class o (spec/protocol.md §5.4.2): ordering two floats of one row is
// exact, unlike joining on float equality.
func (c columnClass) comparesWith(o columnClass) bool {
	usable := func(x columnClass) bool { return x != classJSON && x != classArray && x != classOther }
	if !usable(c) || !usable(o) {
		return false
	}
	return c == o || (c == classNumber && o == classFloat) || (c == classFloat && o == classNumber)
}

func classEnum(enumType string) columnClass { return columnClass{kind: "enum", enumType: enumType} }

// classOfForm is the class of a typed column, read from its value form so a
// backend's class and typed comparison can't disagree.
func classOfForm(f valueForm) (columnClass, bool) {
	switch f {
	case formMysqlDecimal, formPgNumeric:
		return classNumber, true
	case formMysqlFloat, formPgFloat:
		return classFloat, true
	case formMysqlDate, formMysqlDatetime, formPgDate, formPgTimestamp, formPgTimestampTz:
		return classTemporal, true
	case formMysqlTime, formPgTime, formPgTimeTz:
		return classTime, true
	case formBoolean:
		return classBoolean, true
	case formHex:
		return classBinary, true
	case formMysqlBits:
		return classOther, true
	}
	return columnClass{}, false
}

// typedClass is the class typed comparison implies, if any.
func typedClass(t *typedCompare) (columnClass, bool) {
	if t == nil {
		return columnClass{}, false
	}
	return classOfForm(t.form)
}

// typedCompare is how a filter compares a column in its own type
// (spec/protocol.md §5.4.2): the form a value must have, and the engine's cast
// target for the bound value, from a hardcoded per-engine table or, on
// Postgres, the column's catalog type quoted as identifiers ("" binds it
// bare).
type typedCompare struct {
	// form is formNone where the value is not checked: SQLite does not enforce column
	// types, and Postgres reads its other types, boolean and bytea aside, itself.
	form valueForm
	cast string
	// intCast is the target for a whole number that fits 64 bits, so an
	// integer column keeps its index (Postgres compares int = numeric by
	// converting the column).
	intCast string
	// boolWords: the column also takes true and false, bound as 1 and 0.
	boolWords bool
	// infWords: the column renders an infinity as Inf or -Inf, which SQLite
	// does not read as a number, so those are bound as 1e999 and -1e999.
	infWords bool
	// bindsBytes: a formHex value is decoded and bound as its bytes, so the
	// column's index serves it; Postgres decodes its own.
	bindsBytes bool
}

// bound is the value as bound: true and false become 1 and 0 where
// boolWords, and Inf and -Inf become 1e999 and -1e999 where infWords.
func (t *typedCompare) bound(v string) string {
	if n, ok := boolWord(v); ok && t.boolWords {
		return n
	}
	if t.infWords {
		switch v {
		case "Inf":
			return "1e999"
		case "-Inf":
			return "-1e999"
		}
	}
	return v
}

// enumLabels are the values a column can hold, as its catalog lists them (MySQL ENUM).
type enumLabels struct {
	labels []string
	// foldCase: the column's collation ignores case.
	foldCase bool
}

func (l *enumLabels) admits(v string) bool {
	for _, label := range l.labels {
		if label == v || (l.foldCase && strings.ToLower(label) == strings.ToLower(v)) {
			return true
		}
	}
	return false
}

// describe leaves out ”, MySQL's value for an invalid one, which no one means to type.
func (l *enumLabels) describe() string {
	const shown = 10
	var named []string
	for _, label := range l.labels {
		if label != "" {
			named = append(named, "'"+strings.ReplaceAll(label, "'", "''")+"'")
		}
	}
	more := ""
	if len(named) > shown {
		named, more = named[:shown], ", …"
	}
	return "one of " + strings.Join(named, ", ") + more
}

// castFor is the cast target for one bound value.
func (t *typedCompare) castFor(v string) string {
	if t.intCast != "" {
		if _, err := strconv.ParseInt(v, 10, 64); err == nil {
			return t.intCast
		}
	}
	return t.cast
}

// namesZeroDate: MySQL's NO_ZERO_DATE mode rejects a zero-date literal
// (error 1525), so a condition naming one compares the column's text instead.
func (t *typedCompare) namesZeroDate(values []string) bool {
	if t == nil || (t.form != formMysqlDate && t.form != formMysqlDatetime) {
		return false
	}
	for _, v := range values {
		if strings.HasPrefix(v, "0000-00-00") {
			return true
		}
	}
	return false
}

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
	name     string
	typeName string
	class    columnClass
	render   cellRender
	// compare is nil when filters compare the column's text cast.
	compare    *typedCompare
	collation  *string     // set where two text collations can clash (spec/protocol.md §5.4.1)
	labels     *enumLabels // the only values a comparison may name, where the catalog lists them
	key        KeyKind
	references *ColumnRef
	comment    string
	// sortsByPrefix: MySQL compares a whole text or blob when sorting, and
	// fails (error 1038) once one value outgrows the sort buffer.
	sortsByPrefix bool
}

func (c colMeta) columnInfo() ColumnInfo {
	return ColumnInfo{
		Name: c.name, Type: c.typeName, Class: c.class.kind, EnumType: c.class.enumType, Collation: c.collationName(),
		Key: c.key, References: c.references, Comment: c.comment,
	}
}

// collationName is the collation to send: only a text column's can clash in a
// comparison.
func (c colMeta) collationName() string {
	if c.collation == nil || c.class != classText {
		return ""
	}
	return *c.collation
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
	EnumType   string     `json:"enum_type,omitempty"`
	Collation  string     `json:"collation,omitempty"`
	Key        KeyKind    `json:"key,omitempty"`
	References *ColumnRef `json:"references,omitempty"`
	Comment    string     `json:"comment,omitempty"`
}

// JoinData is the response body of GET /api/tables/join (§5.11.4).
type JoinData struct {
	Columns []JoinColumnInfo     `json:"columns"`
	Rows    []map[string]*string `json:"rows"`
	HasMore bool                 `json:"has_more"`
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

type joinOn struct{ leftPos, leftCol, rightCol int }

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

func describeCol(t tableMeta, c colMeta) string {
	return fmt.Sprintf("%s.%s (%s)", t.name, c.name, c.typeName)
}

func unjoinable(position int, t tableMeta, c colMeta) error {
	why := ""
	if c.class == classFloat {
		why = ": floating-point values are not compared exactly"
	}
	return badJoin("join %d on: %s cannot be used in a join%s", position, describeCol(t, c), why)
}

func checkJoinPair(position int, lt tableMeta, lc colMeta, rt tableMeta, rc colMeta) error {
	if !lc.class.joinable() {
		return unjoinable(position, lt, lc)
	}
	if !rc.class.joinable() {
		return unjoinable(position, rt, rc)
	}
	if lc.class != rc.class {
		return badJoin("join %d on: %s cannot be joined to %s", position, describeCol(lt, lc), describeCol(rt, rc))
	}
	if x, y, clash := collationClash(lc, rc); clash {
		return badJoin("join %d on: %s and %s use different text collations (%s and %s)",
			position, describeCol(lt, lc), describeCol(rt, rc), x, y)
	}
	return nil
}

// collationClash reports two columns that both report a collation and differ:
// the engine refuses to compare them (spec/protocol.md §5.11.2); on MySQL that
// includes two ENUMs of one label list (error 1267).
func collationClash(lc, rc colMeta) (string, string, bool) {
	if lc.collation != nil && rc.collation != nil && *lc.collation != *rc.collation {
		return *lc.collation, *rc.collation, true
	}
	return "", "", false
}

// resolveOperand finds a condition's value_column at its position and checks
// that it compares with the condition's own column (spec/protocol.md §5.4.2).
func resolveOperand(at string, tables []tableMeta, pos, col int, v *ColumnOperand) (*[2]int, error) {
	rpos := 0
	if v.Join != nil {
		rpos = *v.Join
	}
	if rpos < 0 || rpos >= len(tables) {
		return nil, filterErr("condition %s: value_column join position %d is not in the join", at, rpos)
	}
	rcol, err := tables[rpos].index(*v.Column)
	if err != nil {
		return nil, err
	}
	lt, rt := tables[pos], tables[rpos]
	lc, rc := lt.columns[col], rt.columns[rcol]
	left, right := describeCol(lt, lc), describeCol(rt, rc)
	if !lc.class.comparesWith(rc.class) {
		return nil, filterErr("condition %s: %s cannot be compared with %s", at, left, right)
	}
	if x, y, clash := collationClash(lc, rc); clash {
		return nil, filterErr("condition %s: %s and %s use different text collations (%s and %s)", at, left, right, x, y)
	}
	return &[2]int{rpos, rcol}, nil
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
			lt := tables[pair.Left.Join]
			lc, err := lt.joinIndex(pair.Left.Column)
			if err != nil {
				return nil, err
			}
			rc, err := tables[position].joinIndex(pair.Right)
			if err != nil {
				return nil, err
			}
			if err := checkJoinPair(position, lt, lt.columns[lc], tables[position], tables[position].columns[rc]); err != nil {
				return nil, err
			}
			ons = append(ons, joinOn{leftPos: pair.Left.Join, leftCol: lc, rightCol: rc})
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
			if err := checkPathColumn(at, tables[pos].columns[col], c); err != nil {
				return nil, err
			}
			if err := checkTypedValues(tables[pos].columns[col], c); err != nil {
				return nil, err
			}
			var rhs *[2]int
			if c.ValueColumn != nil {
				if rhs, err = resolveOperand(at, tables, pos, col, c.ValueColumn); err != nil {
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
	// castParam converts a bound placeholder to a typedCompare cast target.
	castParam func(placeholder, target string) string
	numbered  bool // $n placeholders (Postgres) instead of ?
	ilike     ilikeStyle
	// likeEscape is appended to every LIKE, so \ escapes %, _ and itself
	// (spec/protocol.md §5.4.2): SQLite has no default escape character.
	likeEscape string
	// comparesBare reports whether a condition without a typed comparison
	// or a JSON path compares the column as stored rather than its text;
	// nil means never.
	comparesBare func(col colMeta, op string) bool
	// jsonPath renders the text at a validated path inside a JSON column;
	// bind records each value and returns its placeholder.
	jsonPath func(expr string, path []PathStep, bind func(string) string) string
	// valueCounts renders the value-counts statement without its leading
	// select (spec/protocol.md §5.13), given the group expression, the text
	// of a column without a typedCompare, whose type may have equality but no
	// ordering ("" for a typed column), the expression ties sort by where it
	// is not the group ("" unless sortsByPrefix), the rendering of the
	// subquery's group column g.k, and the "from … [where …]" it groups.
	// Columns: the rendering, its count, the group count and the row total.
	valueCounts func(group, textTie, sortTie, value, fromWhere string) string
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
// characters in keys.
func jsonPathString(path []PathStep) string {
	var b strings.Builder
	b.WriteString("$")
	for _, s := range path {
		if s.IsIndex {
			fmt.Fprintf(&b, "[%d]", s.Index)
		} else {
			b.WriteString(`."` + s.Key + `"`)
		}
	}
	return b.String()
}

// checkPathColumn re-checks a path for callers that bypass ParseFilter; a
// path is valid only on a class json column.
func checkPathColumn(at string, col colMeta, c Condition) error {
	if c.Path == nil {
		return nil
	}
	if err := checkPath(at, c.Path); err != nil {
		return err
	}
	if col.class != classJSON {
		return filterErr("condition %s: column %q is not JSON; only json columns take a path", at, col.name)
	}
	return nil
}

// checkTypedValues is the column-typed half of the spec/protocol.md §5.4.2
// value check.
func checkTypedValues(col colMeta, c Condition) error {
	if c.Value == nil || opIsPattern(c.Op) || c.Path != nil {
		return nil
	}
	for _, v := range c.Value.Items {
		if col.labels != nil && !col.labels.admits(v) {
			return filterErr("value %q for column %q must be %s", v, col.name, col.labels.describe())
		}
		if col.compare == nil || col.compare.form == formNone {
			continue
		}
		_, word := boolWord(v)
		if !col.compare.form.accepts(v) && !(col.compare.boolWords && word) {
			want := col.compare.form.describe()
			if col.compare.boolWords {
				want += ", or true or false"
			}
			return filterErr("value %q for column %q must be %s", v, col.name, want)
		}
	}
	return nil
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
// the values in placeholder order, each a string or, where
// typedCompare.bindsBytes, a []byte. Numbered placeholders start at
// firstParam.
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
	var items []string
	if c.Value != nil {
		items = c.Value.Items
	}
	typed := t.col.compare
	if c.Path != nil || opIsPattern(c.Op) || typed.namesZeroDate(items) {
		typed = nil
	}
	var lhs string
	switch {
	case c.Path != nil:
		lhs = d.jsonPath(t.expr, c.Path, func(v string) string { return bind(v) })
	case typed != nil, d.comparesBare != nil && d.comparesBare(t.col, c.Op):
		lhs = t.expr
	default:
		lhs = d.render(t.expr, t.col.render)
	}
	placeholder := func(v string) string {
		if typed == nil {
			return bind(v)
		}
		v = typed.bound(v)
		if typed.bindsBytes {
			if b, ok := hexBytes(v); ok {
				return bind(b)
			}
		}
		p := bind(v)
		if target := typed.castFor(v); target != "" {
			return d.castParam(p, target)
		}
		return p
	}
	var inner string
	switch c.Op {
	case "IS NULL", "IS NOT NULL":
		inner = fmt.Sprintf("%s %s", lhs, opSQL(c.Op))
	case "IN":
		list := make([]string, len(items))
		for k, v := range items {
			list[k] = placeholder(v)
		}
		inner = fmt.Sprintf("%s IN (%s)", lhs, strings.Join(list, ", "))
	case "BETWEEN":
		lo := placeholder(items[0])
		inner = fmt.Sprintf("%s BETWEEN %s AND %s", lhs, lo, placeholder(items[1]))
	case "ILIKE":
		switch d.ilike {
		case ilikeNative:
			inner = fmt.Sprintf("%s ILIKE %s", lhs, placeholder(items[0]))
		case ilikeLike:
			inner = fmt.Sprintf("%s LIKE %s%s", lhs, placeholder(items[0]), d.likeEscape)
		default:
			inner = fmt.Sprintf("LOWER(%s) LIKE LOWER(%s)%s", lhs, placeholder(items[0]), d.likeEscape)
		}
	case "LIKE":
		inner = fmt.Sprintf("%s LIKE %s%s", lhs, placeholder(items[0]), d.likeEscape)
	default:
		inner = fmt.Sprintf("%s %s %s", lhs, opSQL(c.Op), placeholder(items[0]))
	}
	return inner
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
			if err := checkPathColumn(at, col, c); err != nil {
				return nil, err
			}
			if err := checkTypedValues(col, c); err != nil {
				return nil, err
			}
			rhs := ""
			if c.ValueColumn != nil {
				operand, err := resolveOperand(at, []tableMeta{table}, 0, idx, c.ValueColumn)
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
	keys := joinOrderKeys(p.tables, p.ons)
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
	textTie := ""
	if col.compare == nil {
		textTie = d.render(expr, col.render)
	}
	value := "g.k"
	if !col.render.ordersByText() {
		value = d.render("g.k", col.render)
	}
	sortTie := ""
	if col.sortsByPrefix {
		sortTie = sortExpr(d, expr, col)
	}
	return d.valueCounts(orderExpr(d, expr, col.render), textTie, sortTie, value, fromWhere)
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
			// Right column first: SQLite compares with the left operand's collation, which key pruning (joinOrderKeys) relies on.
			conds[k] = fmt.Sprintf("%s = %s", alias(position, on.rightCol), alias(on.leftPos, on.leftCol))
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
// in position order. A key whose every column an on pair binds, at the same
// type and collation, to a table already fixed by earlier keys is left out:
// it cannot change the order (spec/protocol.md §5.11.3).
func joinOrderKeys(tables []tableMeta, ons [][]joinOn) [][2]int {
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
				return on.rightCol == k && fixed[on.leftPos] &&
					l.typeName == r.typeName && sameCollation(l.collation, r.collation)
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
			Class: c.class.kind, EnumType: c.class.enumType, Collation: c.collationName(),
			Key: c.key, References: c.references, Comment: c.comment,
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
