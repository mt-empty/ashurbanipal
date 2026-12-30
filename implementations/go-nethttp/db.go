package ashurbanipal

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"time"
)

// KeyKind is "pk" or "fk" — spec/protocol.md §5.4.1.
type KeyKind string

const (
	KeyPK KeyKind = "pk"
	KeyFK KeyKind = "fk"
)

// ColumnRef is the {table, column} a foreign-key column references.
type ColumnRef struct {
	Table  string `json:"table"`
	Column string `json:"column"`
	// Schema is set only when the referenced table's schema differs from the referencing
	// column's.
	Schema string `json:"schema,omitempty"`
}

// ColumnPair is one {from, to} pairing of an incoming FK (spec/protocol.md
// §5.9): from is the referencing column, to the referenced column; a
// composite FK has more than one.
type ColumnPair struct {
	From string `json:"from"`
	To   string `json:"to"`
}

// ReferencedByEntry is one FK constraint elsewhere in the source whose
// target is the requested table (spec/protocol.md §5.9 — the reverse of
// ColumnRef).
type ReferencedByEntry struct {
	Table string `json:"table"`
	// Set only when the referencing table's schema differs from the
	// resolved one — the opposite end of the relationship from
	// ColumnRef.Schema.
	Schema     string       `json:"schema,omitempty"`
	Constraint string       `json:"constraint"`
	Columns    []ColumnPair `json:"columns"`
}

// ForeignKeyTarget is the referenced end of a ForeignKey. Schema is set only
// when it differs from the resolved one.
type ForeignKeyTarget struct {
	Table  string `json:"table"`
	Schema string `json:"schema,omitempty"`
}

// ForeignKey is one foreign key with at least one end in the resolved schema
// (spec/protocol.md §5.14): an edge of the schema diagram. Schema is the
// referencing table's, set only when it differs from the resolved one.
type ForeignKey struct {
	Table      string           `json:"table"`
	Schema     string           `json:"schema,omitempty"`
	Constraint string           `json:"constraint"`
	References ForeignKeyTarget `json:"references"`
	Columns    []ColumnPair     `json:"columns"`
}

// IndexInfo is one index of a table (spec/protocol.md §5.10). Columns are
// the key columns in index order; an expression entry is its expression text.
type IndexInfo struct {
	Name    string   `json:"name"`
	Columns []string `json:"columns"`
	Unique  bool     `json:"unique"`
	Method  string   `json:"method"`
	// Predicate is the partial-index WHERE text; omitted for a non-partial index.
	Predicate string `json:"predicate,omitempty"`
}

// ConstraintPK is a table's primary key; Name is omitted when the engine
// reports none.
type ConstraintPK struct {
	Name    string   `json:"name,omitempty"`
	Columns []string `json:"columns"`
}

// ConstraintUnique is one unique constraint.
type ConstraintUnique struct {
	Name    string   `json:"name"`
	Columns []string `json:"columns"`
}

// ConstraintFK is an outgoing foreign key, single-column or composite.
// Table/Schema name the referenced table; Schema is set only when it
// differs from the resolved one. OnDelete/OnUpdate are one of CASCADE,
// RESTRICT, SET NULL, SET DEFAULT, NO ACTION.
type ConstraintFK struct {
	Name     string       `json:"name"`
	Table    string       `json:"table"`
	Schema   string       `json:"schema,omitempty"`
	Columns  []ColumnPair `json:"columns"`
	OnDelete string       `json:"on_delete"`
	OnUpdate string       `json:"on_update"`
}

// ConstraintCheck is one check constraint; Expression is omitted where the
// engine cannot supply the SQL text.
type ConstraintCheck struct {
	Name       string `json:"name"`
	Expression string `json:"expression,omitempty"`
}

// Constraints groups a table's whole-object constraints. The slices are
// always non-nil so they encode as [] rather than null.
type Constraints struct {
	PrimaryKey  *ConstraintPK      `json:"primary_key,omitempty"`
	Unique      []ConstraintUnique `json:"unique"`
	ForeignKeys []ConstraintFK     `json:"foreign_keys"`
	Check       []ConstraintCheck  `json:"check"`
}

// Structure is the response body of GET /api/tables/structure (§5.10).
type Structure struct {
	Indexes     []IndexInfo `json:"indexes"`
	Constraints Constraints `json:"constraints"`
}

// newStructure returns a Structure whose slices are non-nil.
func newStructure() Structure {
	return Structure{
		Indexes: []IndexInfo{},
		Constraints: Constraints{
			Unique:      []ConstraintUnique{},
			ForeignKeys: []ConstraintFK{},
			Check:       []ConstraintCheck{},
		},
	}
}

// ColumnInfo is one column's metadata, sourced entirely from schema
// catalogs (spec/protocol.md §5.4.1) — never used to build SQL itself.
type ColumnInfo struct {
	Name       string     `json:"name"`
	Type       string     `json:"type"`
	Class      string     `json:"class"` // the §5.4.1 column class
	Key        KeyKind    `json:"key,omitempty"`
	References *ColumnRef `json:"references,omitempty"`
	Comment    string     `json:"comment,omitempty"`
}

// TableKind is what a GET /api/tables entry is (spec/protocol.md §5.2).
type TableKind string

const (
	KindTable            TableKind = "table"
	KindView             TableKind = "view"
	KindMaterializedView TableKind = "materialized_view"
)

// MarshalText writes an unset kind as "table", so a host DbSource that never
// sets Kind still sends a value spec/protocol.md §5.2 allows.
func (k TableKind) MarshalText() ([]byte, error) {
	if k == "" {
		return []byte(KindTable), nil
	}
	return []byte(k), nil
}

// TableInfo is one entry of GET /api/tables.
type TableInfo struct {
	Name    string    `json:"name"`
	Kind    TableKind `json:"kind"`
	Comment *string   `json:"comment,omitempty"`
}

// TableData is the full response body of GET /api/tables/data.
type TableData struct {
	Columns     []ColumnInfo         `json:"columns"`
	Rows        []map[string]*string `json:"rows"`
	TotalApprox int64                `json:"total_approx"`
	Warnings    *Warnings            `json:"warnings,omitempty"`
}

// Warnings is what MySQL or MariaDB warned about while running a filter or a
// join (spec/protocol.md §5.4.5).
type Warnings struct {
	// First is the first warning, in the database's own words.
	First string `json:"first"`
	Count int64  `json:"count"`
}

// RowCount is the number of rows matching a filter or a join
// (spec/protocol.md §5.12).
type RowCount struct {
	Count    int64     `json:"count"`
	Warnings *Warnings `json:"warnings,omitempty"`
}

// CountEntry is one entry of GET /api/table-counts.
type CountEntry struct {
	Table      string `json:"table"`
	ApproxRows int64  `json:"approx_rows"`
}

// CommonValueEntry is one entry of GET /api/tables/common-values.
type CommonValueEntry struct {
	Value string  `json:"value"`
	Freq  float32 `json:"freq"`
}

// QueryOpts parameterizes GET /api/tables/data.
type QueryOpts struct {
	Limit      int64
	Offset     int64
	Sort       *string
	Descending bool
	Filter     []Condition
}

// Engine is a source's database engine as /api/sources reports it
// (spec/protocol.md §5.8); MariaDB is EngineMySQL.
type Engine string

const (
	EnginePostgres Engine = "postgres"
	EngineMySQL    Engine = "mysql"
	EngineSQLite   Engine = "sqlite"
)

// DbSource is the database seam; routes never touch drivers directly.
// Every query is timeout-bounded, with enforcement varying by engine
// (spec/protocol.md §1; docs/adapter-decisions.md §6).
type DbSource interface {
	// Engine is a constant per implementation: /api/sources never queries
	// the database (spec/protocol.md §5.8).
	Engine() Engine
	// ListSchemas lists the schemas the UI can switch between
	// (spec/protocol.md §5.7).
	ListSchemas(ctx context.Context) (SchemaListing, error)
	// ListTables lists a schema's tables and views, whether or not the role
	// can read them (spec/protocol.md §5.2).
	ListTables(ctx context.Context, schema *string) ([]TableInfo, error)
	// TableCounts gives an approximate row count per table, -1 where the
	// engine has no estimate (spec/protocol.md §5.3).
	TableCounts(ctx context.Context, schema *string) ([]CountEntry, error)
	// QueryTable returns one page of a table's rows, filtered and sorted
	// (spec/protocol.md §5.4).
	QueryTable(ctx context.Context, schema *string, table string, opts QueryOpts) (TableData, error)
	// CommonValues lists a column's most common values, each with its share of
	// the rows, from 0 to 1 (spec/protocol.md §5.5).
	CommonValues(ctx context.Context, schema *string, table, column string) ([]CommonValueEntry, error)
	// ReferencedBy lists every FK constraint elsewhere in the source whose
	// target is table (spec/protocol.md §5.9).
	ReferencedBy(ctx context.Context, schema *string, table string) ([]ReferencedByEntry, error)
	// ForeignKeys lists every foreign key with an end in schema
	// (spec/protocol.md §5.14).
	ForeignKeys(ctx context.Context, schema *string) ([]ForeignKey, error)
	// Structure reports table's indexes and constraints (spec/protocol.md §5.10).
	Structure(ctx context.Context, schema *string, table string) (Structure, error)
	// QueryJoin serves GET /api/tables/join (spec/protocol.md §5.11).
	QueryJoin(ctx context.Context, schema *string, spec JoinSpec, opts JoinOpts) (JoinData, error)
	// CountTable is the exact number of rows QueryTable returns across all
	// pages for filter (spec/protocol.md §5.12.1).
	CountTable(ctx context.Context, schema *string, table string, filter []Condition) (RowCount, error)
	// CountJoin is the exact number of rows QueryJoin returns across all
	// pages for spec and filter (spec/protocol.md §5.12.2).
	CountJoin(ctx context.Context, schema *string, spec JoinSpec, filter []Condition) (RowCount, error)
	// ValueCounts groups the rows QueryTable returns across all pages for
	// filter by column (spec/protocol.md §5.13.1).
	ValueCounts(ctx context.Context, schema *string, table, column string, filter []Condition) (ValueCounts, error)
	// ValueCountsJoin groups the rows QueryJoin returns across all pages for
	// spec and filter by column of the table at columnJoin (spec/protocol.md
	// §5.13.2).
	ValueCountsJoin(ctx context.Context, schema *string, spec JoinSpec, columnJoin int, column string, filter []Condition) (ValueCounts, error)
}

// ValueCount is one group of a value-counts response; Value is nil for the
// NULLs.
type ValueCount struct {
	Value *string `json:"value"`
	Count int64   `json:"count"`
}

// ValueCounts is the most common values of one column (spec/protocol.md
// §5.13.1).
type ValueCounts struct {
	Values       []ValueCount `json:"values"`
	GroupCount   int64        `json:"group_count"`
	MatchingRows int64        `json:"matching_rows"`
}

// scanValueCounts reads (value, count, group count, row total) rows, the
// value as a page cell is read; no rows is no groups.
func scanValueCounts(rows *sql.Rows) (ValueCounts, error) {
	out := ValueCounts{Values: []ValueCount{}}
	for rows.Next() {
		var v cellValue
		var n int64
		if err := rows.Scan(&v, &n, &out.GroupCount, &out.MatchingRows); err != nil {
			return ValueCounts{}, err
		}
		out.Values = append(out.Values, ValueCount{Value: v.asJSON(), Count: n})
	}
	return out, rows.Err()
}

// queryer is satisfied by *sql.DB, *sql.Conn and *sql.Tx, so catalog helpers run
// unpinned or pinned to one operation (docs/design.md §5).
type queryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

// SchemaListing is a source's browsable schemas plus the one an absent
// schema param resolves to: nil when the connection has no default schema,
// or its default is not listed (spec/protocol.md §5.7).
type SchemaListing struct {
	Schemas []string
	Default *string
}

func newSchemaListing(schemas []string, def *string) SchemaListing {
	if schemas == nil {
		schemas = []string{}
	}
	if def != nil {
		if _, ok := findExact(schemas, *def); !ok {
			def = nil
		}
	}
	return SchemaListing{Schemas: schemas, Default: def}
}

// errNoDefaultSchema rejects an absent schema param on a connection with no
// default schema (spec/protocol.md §1).
func errNoDefaultSchema() error {
	return &NotAllowedError{Kind: NotAllowedSchema, What: "no schema given, and this connection has no default schema"}
}

// requireExact returns name's catalog spelling, or a NotAllowedError when the
// allow-list lacks it.
func requireExact(allowed []string, name string, kind NotAllowedKind) (string, error) {
	if real, ok := findExact(allowed, name); ok {
		return real, nil
	}
	var noun string
	switch kind {
	case NotAllowedSchema:
		noun = "schema"
	case NotAllowedTable:
		noun = "table"
	case NotAllowedColumn:
		noun = "column"
	default:
		panic(fmt.Sprintf("requireExact called with kind %d", kind))
	}
	return "", &NotAllowedError{Kind: kind, What: fmt.Sprintf("%s %q", noun, name)}
}

// quoteIdent double-quotes a name by doubling embedded `"`; callers pass only
// names already matched against the live catalog (spec/protocol.md §6).
func quoteIdent(s string) string {
	return "\"" + strings.ReplaceAll(s, "\"", "\"\"") + "\""
}

func findExact(haystack []string, needle string) (string, bool) {
	for _, s := range haystack {
		if s == needle {
			return s, true
		}
	}
	return "", false
}

// cellValue accepts the text-cast values required by spec/protocol.md §5.4.3
// without aborting a row for an unexpected driver value.
type cellValue struct {
	null bool
	str  string
}

func (c *cellValue) Scan(src interface{}) error {
	switch v := src.(type) {
	case nil:
		c.null = true
	case string:
		c.str = v
	case []byte:
		c.str = string(v)
	default:
		c.str = "<undecodable>"
	}
	return nil
}

func (c *cellValue) asJSON() *string {
	if c.null {
		return nil
	}
	s := c.str
	return &s
}

type rowScanner interface {
	Next() bool
	Scan(...interface{}) error
	Err() error
}

// scanLabeledRow reads the current row as text cells keyed by label.
func scanLabeledRow(rows rowScanner, labels []string) (map[string]*string, error) {
	cells := make([]interface{}, len(labels))
	values := make([]cellValue, len(labels))
	for i := range values {
		cells[i] = &values[i]
	}
	if err := rows.Scan(cells...); err != nil {
		return nil, err
	}
	row := make(map[string]*string, len(labels))
	for i, label := range labels {
		row[label] = values[i].asJSON()
	}
	return row, nil
}

// scanLabeledRows reads every row; the query's own LIMIT bounds them.
func scanLabeledRows(rows rowScanner, labels []string) ([]map[string]*string, error) {
	out := []map[string]*string{}
	for rows.Next() {
		row, err := scanLabeledRow(rows, labels)
		if err != nil {
			return nil, err
		}
		out = append(out, row)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// field is one scan target and the column it must come from.
type field struct {
	column string
	dest   any
}

// scanFields scans the current row into each field's dest, after checking
// that the row's columns are the fields' columns in the same order, so a
// reordered select list fails instead of filling the wrong field.
func scanFields(rows *sql.Rows, fields ...field) error {
	columns, err := rows.Columns()
	if err != nil {
		return err
	}
	if len(columns) != len(fields) {
		return fmt.Errorf("scan: query returns %d columns, want %d", len(columns), len(fields))
	}
	dest := make([]any, len(fields))
	for i, f := range fields {
		if columns[i] != f.column {
			return fmt.Errorf("scan: column %d is %q, want %q", i, columns[i], f.column)
		}
		dest[i] = f.dest
	}
	return rows.Scan(dest...)
}

// mergeRuns merges each item into the one before it while sameRun holds,
// turning one catalog row per column into one entry per index or
// constraint. It relies on the caller's ORDER BY putting a run's rows
// adjacent. The result is always non-nil (empty, never null on the wire).
func mergeRuns[T any](items []T, sameRun func(a, b T) bool, merge func(last *T, item T)) []T {
	out := make([]T, 0, len(items))
	for _, item := range items {
		if n := len(out); n > 0 && sameRun(out[n-1], item) {
			merge(&out[n-1], item)
			continue
		}
		out = append(out, item)
	}
	return out
}

// The name-keyed runs every engine's Structure merges.
func sameIndex(a, b IndexInfo) bool           { return a.Name == b.Name }
func mergeIndex(last *IndexInfo, b IndexInfo) { last.Columns = append(last.Columns, b.Columns...) }
func sameUnique(a, b ConstraintUnique) bool   { return a.Name == b.Name }
func mergeUnique(last *ConstraintUnique, b ConstraintUnique) {
	last.Columns = append(last.Columns, b.Columns...)
}
func sameFK(a, b ConstraintFK) bool              { return a.Name == b.Name }
func mergeFK(last *ConstraintFK, b ConstraintFK) { last.Columns = append(last.Columns, b.Columns...) }

// groupReferencedBy merges single-pair ReferencedByEntry rows into one
// entry per (schema, table, constraint). Each backend maps its own row
// shape (and applies any allow-list filter) before calling this.
func groupReferencedBy(rows []ReferencedByEntry) []ReferencedByEntry {
	return mergeRuns(rows,
		func(a, b ReferencedByEntry) bool {
			return a.Table == b.Table && a.Schema == b.Schema && a.Constraint == b.Constraint
		},
		func(last *ReferencedByEntry, b ReferencedByEntry) { last.Columns = append(last.Columns, b.Columns...) })
}

// groupForeignKeys merges single-pair ForeignKey rows into one entry per
// (schema, table, constraint).
func groupForeignKeys(rows []ForeignKey) []ForeignKey {
	return mergeRuns(rows,
		func(a, b ForeignKey) bool {
			return a.Table == b.Table && a.Schema == b.Schema && a.Constraint == b.Constraint
		},
		func(last *ForeignKey, b ForeignKey) { last.Columns = append(last.Columns, b.Columns...) })
}

// otherSchema is name, or "" when it is the resolved schema.
func otherSchema(name, resolved string) string {
	if name == resolved {
		return ""
	}
	return name
}

// queryStrings runs a bounded query whose rows are one text column.
func queryStrings(ctx context.Context, q queryer, timeout time.Duration, query string, args ...any) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// pickSchema resolves the requested schema, or the connection's default when
// none is requested, against the allow-list (spec/protocol.md §5).
func pickSchema(schemas []string, requested *string, defaultSchema func() (*string, error)) (string, error) {
	resolved := requested
	if resolved == nil {
		def, err := defaultSchema()
		if err != nil {
			return "", err
		}
		if def == nil {
			return "", errNoDefaultSchema()
		}
		resolved = def
	}
	return requireExact(schemas, *resolved, NotAllowedSchema)
}
