//go:build sqlite

package ashurbanipal

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// onlySchema is the only name ListSchemas returns for a single SQLite database.
const onlySchema = "main"

// checkSchema rejects any requested schema other than onlySchema with the
// same NotAllowedError shape Postgres returns for a schema absent from its
// live allow-list, so callers don't need to special-case which backend
// rejected it.
func checkSchema(schema *string) error {
	if schema == nil || *schema == onlySchema {
		return nil
	}
	return &NotAllowedError{Kind: NotAllowedSchema, What: fmt.Sprintf("schema %q", *schema)}
}

// SQLiteSource is optional; SQLite has no per-session schema state, so its
// operations need no schema-pinning transaction (docs/adapter-decisions.md).
type SQLiteSource struct {
	db      *sql.DB
	timeout time.Duration
}

// NewSQLiteSource builds a DbSource backed by db, bounding every query
// (catalog and data alike) by queryTimeoutSecs. db must already be opened
// with a SQLite driver (e.g. modernc.org/sqlite).
func NewSQLiteSource(db *sql.DB, queryTimeoutSecs int) *SQLiteSource {
	return &SQLiteSource{db: db, timeout: time.Duration(effectiveQueryTimeoutSecs(queryTimeoutSecs)) * time.Second}
}

var _ DbSource = (*SQLiteSource)(nil)

func init() {
	// SQLITE_INTERRUPT (9): what the driver returns when a canceled context
	// aborts a running statement.
	registerTimeoutDetector(func(err error) bool {
		var coded interface{ Code() int }
		return errors.As(err, &coded) && coded.Code() == 9
	})
	registerDatabaseMessage(func(err error) (string, bool) {
		var coded interface {
			error
			Code() int
		}
		if !errors.As(err, &coded) {
			return "", false
		}
		return coded.Error(), true
	})
}

var sqliteJoinDialect = joinDialect{
	quote:       quoteIdent,
	render:      sqliteRender,
	value:       sqliteValue,
	numbered:    false,
	ilike:       ilikeLike,
	likeEscape:  ` ESCAPE '\'`,
	jsonText:    sqliteJSONText,
	jsonValue:   sqliteJSONValue,
	jsonLiteral: sqliteLiteral,
	valueCounts: func(group, _, value, fromWhere string) string {
		return fmt.Sprintf(`%[2]s as v, n, group_count, total from (select %[1]s as k, count(*) as n, `+
			`count(*) over () as group_count, sum(count(*)) over () as total `+
			`%[3]s group by %[1]s order by count(*) desc, %[1]s is null, %[1]s limit %[4]d) g `+
			`order by n desc, g.k is null, g.k`,
			group, value, fromWhere, valueCountsLimit)
	},
}

// sqliteRender: hex(NULL) is an empty string, hence the CASE.
func sqliteRender(c string, r cellRender) string {
	if r == renderHex {
		return "CASE WHEN " + c + ` IS NOT NULL THEN '\x' || lower(hex(` + c + ")) END"
	}
	return "CAST(" + c + " AS TEXT)"
}

// sqliteJSONText: SQLite does not enforce a declared JSON type and
// json_extract raises on a cell that is not JSON, hence json_valid.
// json_extract returns 1/0 for booleans and an INTEGER for a number, hence
// the json_type branch and the CAST.
func sqliteJSONText(expr string, path []PathStep, bind func(any) string) string {
	p := jsonPathString(path)
	first, second := bind(p), bind(p)
	return "CAST(CASE WHEN json_valid(" + expr + ") THEN CASE json_type(" + expr + ", " + first + ") " +
		"WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' " +
		"ELSE json_extract(" + expr + ", " + second + ") END END AS TEXT)"
}

// sqliteJSONValue: json_extract reads a JSON null as NULL by itself.
func sqliteJSONValue(expr string, path []PathStep, bind func(any) string) (before, after string) {
	return "CASE WHEN json_valid(" + expr + ") THEN json_extract(" + expr + ", " + bind(jsonPathString(path)) + ") END", ""
}

// sqliteValue binds a value for a comparison with col itself, whose affinity
// converts it.
func sqliteValue(col colMeta, v FilterLiteral, bind func(any) string) string {
	if col.render == renderHex && v.Kind == LiteralText {
		if b, ok := hexBytes(v.Text); ok {
			return bind(b)
		}
	}
	return sqliteLiteral(v, bind)
}

// sqliteLiteral binds a value as SQLite reads it unquoted, or quoted text. A
// whole number is an integer, since a TEXT column reads the float 123 as 123.0.
func sqliteLiteral(v FilterLiteral, bind func(any) string) string {
	switch v.Kind {
	case LiteralBool:
		if v.Text == "true" {
			return bind(int64(1))
		}
		return bind(int64(0))
	case LiteralNumber:
		if n, err := strconv.ParseInt(v.Text, 10, 64); err == nil {
			return bind(n)
		}
		// Past a double's range it is an infinity, as in SQL.
		f, _ := strconv.ParseFloat(v.Text, 64)
		return bind(f)
	}
	return bind(v.Text)
}

// sqliteColMeta is a column with everything its declared type decides.
func sqliteColMeta(name, declared string, strict bool) colMeta {
	col := colMeta{name: name, typeName: declared, class: sqliteColumnClass(declared, strict)}
	if declared == "" {
		col.typeName = "unknown"
	}
	switch col.class {
	case classBinary:
		col.render = renderHex
	case classUntyped:
		// It converts nothing, so '1' would miss the integer 1 the grid shows alike.
		col.comparison = compareQuotedTextEquality
	}
	return col
}

// sqliteColumnClass maps a declared type to a spec/protocol.md §5.4.1 class:
// recognised names first, then SQLite's affinity rules
// (docs/adapter-decisions/sqlite.md §5.11).
func sqliteColumnClass(declared string, strict bool) columnClass {
	upper := strings.ToUpper(strings.TrimSpace(declared))
	switch base := strings.TrimSpace(strings.SplitN(upper, "(", 2)[0]); {
	case upper == "", strict && upper == "ANY":
		return classUntyped
	case base == "UUID":
		return classUUID
	case base == "BOOLEAN" || base == "BOOL":
		return classBoolean
	case base == "DATE" || base == "DATETIME" || strings.HasPrefix(base, "TIMESTAMP"):
		return classTemporal
	case base == "TIME":
		return classTime
	case base == "JSON" || base == "JSONB":
		return classJSON
	case base == "BINARY" || base == "VARBINARY":
		return classBinary
	case strings.Contains(upper, "INT"):
		return classNumber
	case strings.Contains(upper, "CHAR") || strings.Contains(upper, "CLOB") || strings.Contains(upper, "TEXT"):
		return classText
	case strings.Contains(upper, "BLOB"):
		return classBinary
	case strings.Contains(upper, "REAL") || strings.Contains(upper, "FLOA") || strings.Contains(upper, "DOUB"):
		return classFloat
	}
	return classNumber
}

// sqliteIsStrict reports whether table is STRICT.
func (c *SQLiteSource) sqliteIsStrict(ctx context.Context, q queryer, table string) (bool, error) {
	metaCtx, cancel := c.bounded(ctx)
	defer cancel()
	var strict int64
	err := q.QueryRowContext(metaCtx,
		"select strict from pragma_table_list where schema = 'main' and name = ?", table).Scan(&strict)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return strict != 0, err
}

func (c *SQLiteSource) tableMeta(ctx context.Context, q queryer, table string) (tableMeta, error) {
	strict, err := c.sqliteIsStrict(ctx, q, table)
	if err != nil {
		return tableMeta{}, err
	}
	metaCtx, cancel := c.bounded(ctx)
	rows, err := q.QueryContext(metaCtx,
		"select cid, name, type from pragma_table_xinfo(?) where hidden <> 1 order by cid", table)
	if err != nil {
		cancel()
		return tableMeta{}, mapUnresolvedView(err, table)
	}
	meta := tableMeta{name: table}
	for rows.Next() {
		var cid int64
		var name, declared string
		if err := rows.Scan(&cid, &name, &declared); err != nil {
			rows.Close()
			cancel()
			return tableMeta{}, err
		}
		meta.columns = append(meta.columns, sqliteColMeta(name, declared, strict))
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		cancel()
		return tableMeta{}, mapUnresolvedView(err, table)
	}
	rows.Close()
	cancel()

	pk, fk, err := c.keyMetadata(ctx, q, table)
	if err != nil {
		return tableMeta{}, err
	}
	for i := range meta.columns {
		col := &meta.columns[i]
		col.key, col.references = joinKeyOf(col.name, pk, fk)
	}
	keys, err := c.uniqueKeys(ctx, q, table)
	if err != nil {
		return tableMeta{}, err
	}
	meta.orderKeys = tieBreakKeys(meta.columns, keys)
	return meta, nil
}

// uniqueKeys lists the primary key (an INTEGER PRIMARY KEY has no index row)
// and every unique, non-partial index whose key columns are all NOT NULL table
// columns. An expression key part has no pragma_table_xinfo row.
// pragma_table_info numbers columns without the generated ones, so its cid is
// not the index's.
func (c *SQLiteSource) uniqueKeys(ctx context.Context, q queryer, table string) ([]uniqueKey, error) {
	keyCtx, cancel := c.bounded(ctx)
	defer cancel()
	rows, err := q.QueryContext(keyCtx,
		`select '', 1, name, 1, pk from pragma_table_info(?) where pk > 0
		 union all
		 select il.name, 0, ti.name, ti."notnull", ii.seqno
		 from pragma_index_list(?) il
		 join pragma_index_xinfo(il.name) ii
		 left join pragma_table_xinfo(?) ti on ti.cid = ii.cid
		 where il."unique" = 1 and il.partial = 0 and il.origin <> 'pk' and ii.key = 1
		 order by 1, 5`, table, table, table)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var parts []keyPart
	for rows.Next() {
		var index string
		var primary bool
		var column sql.NullString
		var notNull sql.NullInt64
		var position int64
		if err := rows.Scan(&index, &primary, &column, &notNull, &position); err != nil {
			return nil, err
		}
		parts = append(parts, keyPart{
			index: index, primary: primary, column: column.String,
			usable: primary || (column.Valid && notNull.Int64 == 1),
		})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return groupUniqueKeys(parts), nil
}

// planJoinOn resolves every table of spec on conn, then plans the join
// (spec/protocol.md §5.11.5).
func (c *SQLiteSource) planJoinOn(ctx context.Context, conn *sql.Conn, spec JoinSpec, opts JoinOpts) (*joinPlan, error) {
	allowed, err := c.allowedTablesOn(ctx, conn)
	if err != nil {
		return nil, err
	}
	refs := spec.TableRefs()
	if _, err := tableSchemas(refs, onlySchema, []string{onlySchema}); err != nil {
		return nil, err
	}
	names := make([]string, len(refs))
	for i, ref := range refs {
		names[i] = ref.Table
	}
	metas := map[string]tableMeta{}
	for _, name := range names {
		if _, ok := metas[name]; ok {
			continue
		}
		if _, ok := findExact(allowed, name); !ok {
			return nil, badJoin("unknown table %q", name)
		}
		meta, err := c.tableMeta(ctx, conn, name)
		if err != nil {
			return nil, err
		}
		metas[name] = meta
	}
	tables := make([]tableMeta, len(names))
	for i, name := range names {
		tables[i] = metas[name]
	}
	return planJoin(spec, tables, opts)
}

// CountTable serves GET /api/tables/count (spec/protocol.md §5.12.1).
func (c *SQLiteSource) CountTable(ctx context.Context, schema *string, table string, filter []Condition) (RowCount, error) {
	if err := checkSchema(schema); err != nil {
		return RowCount{}, err
	}
	conn, err := c.conn(ctx)
	if err != nil {
		return RowCount{}, err
	}
	defer conn.Close()
	realTable, err := c.requireTableOn(ctx, conn, table)
	if err != nil {
		return RowCount{}, err
	}
	meta, err := c.tableMeta(ctx, conn, realTable)
	if err != nil {
		return RowCount{}, err
	}
	whereClause, values, err := tableWhereClause(filter, meta, sqliteJoinDialect, countFirstParam)
	if err != nil {
		return RowCount{}, err
	}
	// Identifiers are catalog-validated as in QueryTable; every value is a
	// bound ? parameter.
	return c.scanCount(ctx, conn, fmt.Sprintf("select count(*) from %s%s", quoteIdent(realTable), whereClause), values, len(filter) > 0)
}

// CountJoin serves GET /api/tables/join/count (spec/protocol.md §5.12.2).
func (c *SQLiteSource) CountJoin(ctx context.Context, schema *string, spec JoinSpec, filter []Condition) (RowCount, error) {
	if err := checkSchema(schema); err != nil {
		return RowCount{}, err
	}
	conn, err := c.conn(ctx)
	if err != nil {
		return RowCount{}, err
	}
	defer conn.Close()
	plan, err := c.planJoinOn(ctx, conn, spec, JoinOpts{Filter: filter})
	if err != nil {
		return RowCount{}, err
	}
	// Built from catalog names and generated aliases only.
	body, values := buildJoinCount(plan, sqliteJoinDialect)
	return c.scanCount(ctx, conn, "select "+body, values, plan.compares())
}

// ValueCounts serves GET /api/tables/value-counts (spec/protocol.md §5.13.1).
func (c *SQLiteSource) ValueCounts(ctx context.Context, schema *string, table, column string, filter []Condition) (ValueCounts, error) {
	if err := checkSchema(schema); err != nil {
		return ValueCounts{}, err
	}
	conn, err := c.conn(ctx)
	if err != nil {
		return ValueCounts{}, err
	}
	defer conn.Close()
	realTable, err := c.requireTableOn(ctx, conn, table)
	if err != nil {
		return ValueCounts{}, err
	}
	meta, err := c.tableMeta(ctx, conn, realTable)
	if err != nil {
		return ValueCounts{}, err
	}
	// Identifiers are catalog-validated as in QueryTable; every value is a
	// bound ? parameter.
	body, values, err := buildTableValueCounts(meta, quoteIdent(realTable), column, filter, sqliteJoinDialect)
	if err != nil {
		return ValueCounts{}, err
	}
	return c.scanValueCounts(ctx, conn, "select "+body, values, len(filter) > 0)
}

// ValueCountsJoin serves GET /api/tables/join/value-counts (spec/protocol.md §5.13.2).
func (c *SQLiteSource) ValueCountsJoin(ctx context.Context, schema *string, spec JoinSpec, columnJoin int, column string, filter []Condition) (ValueCounts, error) {
	if err := checkSchema(schema); err != nil {
		return ValueCounts{}, err
	}
	conn, err := c.conn(ctx)
	if err != nil {
		return ValueCounts{}, err
	}
	defer conn.Close()
	plan, err := c.planJoinOn(ctx, conn, spec, JoinOpts{Filter: filter})
	if err != nil {
		return ValueCounts{}, err
	}
	// Built from catalog names and generated aliases only.
	body, values, err := buildJoinValueCounts(plan, sqliteJoinDialect, columnJoin, column)
	if err != nil {
		return ValueCounts{}, err
	}
	return c.scanValueCounts(ctx, conn, "select "+body, values, plan.compares())
}

func (c *SQLiteSource) scanValueCounts(ctx context.Context, conn *sql.Conn, query string, values []any, compares bool) (ValueCounts, error) {
	queryCtx, cancel := c.bounded(ctx)
	defer cancel()
	rows, err := conn.QueryContext(queryCtx, query, values...)
	if err != nil {
		return ValueCounts{}, sqliteQueryError(err, compares)
	}
	defer rows.Close()
	out, err := scanValueCounts(rows)
	return out, sqliteQueryError(err, compares)
}

func (c *SQLiteSource) scanCount(ctx context.Context, conn *sql.Conn, query string, values []any, compares bool) (RowCount, error) {
	queryCtx, cancel := c.bounded(ctx)
	defer cancel()
	var n RowCount
	err := conn.QueryRowContext(queryCtx, query, values...).Scan(&n.Count)
	return n, sqliteQueryError(err, compares)
}

// sqliteQueryError is queryError with SQLite's own codes for trouble.
func sqliteQueryError(err error, compares bool) error {
	var coded interface{ Code() int }
	return queryError(err, compares, errors.As(err, &coded) && sqliteServerTrouble(coded.Code()))
}

// sqliteServerTrouble: SQLITE_BUSY, LOCKED, NOMEM, IOERR, CORRUPT, FULL and
// NOTADB; the low byte of an extended code is its primary one.
func sqliteServerTrouble(code int) bool {
	switch code & 0xff {
	case 5, 6, 7, 10, 11, 13, 26:
		return true
	}
	return false
}

// QueryJoin serves GET /api/tables/join (spec/protocol.md §5.11): every
// lookup and the select run on one pinned connection.
func (c *SQLiteSource) QueryJoin(ctx context.Context, schema *string, spec JoinSpec, opts JoinOpts) (JoinData, error) {
	if err := checkSchema(schema); err != nil {
		return JoinData{}, err
	}
	conn, err := c.conn(ctx)
	if err != nil {
		return JoinData{}, err
	}
	defer conn.Close()

	plan, err := c.planJoinOn(ctx, conn, spec, opts)
	if err != nil {
		return JoinData{}, err
	}

	// The statement is built from catalog names and generated aliases
	// only; every value is a bound ? parameter.
	body, values := buildJoinSelect(plan, sqliteJoinDialect)
	args := make([]interface{}, 0, len(values)+2)
	for _, v := range values {
		args = append(args, v)
	}
	args = append(args, opts.Limit+1, opts.Offset)
	queryCtx, queryCancel := c.bounded(ctx)
	defer queryCancel()
	dataRows, err := conn.QueryContext(queryCtx, "select "+body, args...)
	if err != nil {
		return JoinData{}, sqliteQueryError(err, plan.compares())
	}
	defer dataRows.Close()
	out, hasMore, err := scanJoinPage(dataRows, plan.labels, opts.Limit)
	if err != nil {
		return JoinData{}, sqliteQueryError(err, plan.compares())
	}
	return JoinData{Columns: plan.columnInfos(onlySchema), Rows: out, HasMore: hasMore}, nil
}

// conn is the one connection an operation runs on (spec/protocol.md §1).
func (c *SQLiteSource) conn(ctx context.Context) (*sql.Conn, error) {
	ctx, cancel := c.bounded(ctx)
	defer cancel()
	conn, err := c.db.Conn(ctx)
	if err != nil {
		return nil, &connectionError{err}
	}
	return conn, nil
}

// bounded relies on modernc.org/sqlite honoring database/sql context cancellation.
func (c *SQLiteSource) bounded(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, c.timeout)
}

// listedTablesOn returns the tables and views GET /api/tables lists, and so
// the allow-list every route checks (spec/protocol.md §5.2). A shadow table is a
// virtual table's own storage.
func (c *SQLiteSource) listedTablesOn(ctx context.Context, q queryer) ([]TableInfo, error) {
	ctx, cancel := c.bounded(ctx)
	defer cancel()
	rows, err := q.QueryContext(ctx,
		`select name, type from pragma_table_list
		 where schema = 'main' and type <> 'shadow' and name not like 'sqlite\_%' escape '\'
		 order by name`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []TableInfo{}
	for rows.Next() {
		var name, kind string
		if err := rows.Scan(&name, &kind); err != nil {
			return nil, err
		}
		t := TableInfo{Name: name, Kind: KindTable}
		if kind == "view" {
			t.Kind = KindView
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func (c *SQLiteSource) allowedTablesOn(ctx context.Context, q queryer) ([]string, error) {
	listed, err := c.listedTablesOn(ctx, q)
	if err != nil {
		return nil, err
	}
	return tableNames(listed), nil
}

func tableNames(tables []TableInfo) []string {
	names := make([]string, len(tables))
	for i, t := range tables {
		names[i] = t.Name
	}
	return names
}

// requireTableOn returns the catalog's spelling of an allow-listed table.
func (c *SQLiteSource) requireTableOn(ctx context.Context, q queryer, table string) (string, error) {
	tables, err := c.allowedTablesOn(ctx, q)
	if err != nil {
		return "", err
	}
	return requireExact(tables, table, NotAllowedTable)
}

// allowedColumnsOn returns every column a query can name. hidden is 1 for a
// virtual table's internal column, such as FTS5's rank, and 2 or 3 for a
// generated one.
func (c *SQLiteSource) allowedColumnsOn(ctx context.Context, q queryer, table string) ([]string, error) {
	columns, err := queryStrings(ctx, q, c.timeout,
		"select name from pragma_table_xinfo(?) where hidden <> 1 order by cid", table)
	return columns, mapUnresolvedView(err, table)
}

// mapUnresolvedView: reading a listed name's columns fails with a plain
// SQLITE_ERROR (1) only when it is a view whose definition no longer resolves
// (a dropped table or column) or a virtual table whose module is not loaded.
// spec/protocol.md §2 reports both as not_readable.
func mapUnresolvedView(err error, table string) error {
	var coded interface{ Code() int }
	if errors.As(err, &coded) && coded.Code() == 1 {
		return &NotAllowedError{Kind: NotAllowedNotReadable, What: fmt.Sprintf("table %q", table)}
	}
	return err
}

// Composite FKs are omitted rather than risk mislabeling columns (spec/protocol.md §5.4.1).
func (c *SQLiteSource) keyMetadata(ctx context.Context, q queryer, table string) (map[string]bool, map[string]ColumnRef, error) {
	ctx, cancel := c.bounded(ctx)
	defer cancel()

	pkRows, err := q.QueryContext(ctx,
		"select name, pk from pragma_table_info(?)", table)
	if err != nil {
		return nil, nil, mapUnresolvedView(err, table)
	}
	pkColumns := map[string]bool{}
	for pkRows.Next() {
		var name string
		var pk int64
		if err := pkRows.Scan(&name, &pk); err != nil {
			pkRows.Close()
			return nil, nil, err
		}
		if pk > 0 {
			pkColumns[name] = true
		}
	}
	if err := pkRows.Err(); err != nil {
		pkRows.Close()
		return nil, nil, err
	}
	pkRows.Close()

	// id groups a composite FK's rows. The target is read from the catalog as in
	// foreignKeyRowsOn, which says which keys are left out.
	fkRows, err := q.QueryContext(ctx,
		`select fkl.id, fkl.seq, t.name, fkl."from", coalesce(c.name, fkl."to", 'rowid')
		 from pragma_foreign_key_list(?) fkl
		 cross join sqlite_master t on t.name = fkl."table" collate nocase
		 left join pragma_table_xinfo(t.name) c
		   on case when fkl."to" is null then c.pk = fkl.seq + 1
		           else c.name = fkl."to" collate nocase end
		 where t.type = 'table' and t.name not like 'sqlite\_%' escape '\'
		   and t.name in (select name from pragma_table_list
		                  where schema = 'main' and type = 'table')`, table)
	if err != nil {
		return nil, nil, err
	}
	type fkRow struct {
		id, seq            int64
		refTable, from, to string
	}
	byConstraint := map[int64][]fkRow{}
	for fkRows.Next() {
		var r fkRow
		if err := fkRows.Scan(&r.id, &r.seq, &r.refTable, &r.from, &r.to); err != nil {
			fkRows.Close()
			return nil, nil, err
		}
		byConstraint[r.id] = append(byConstraint[r.id], r)
	}
	if err := fkRows.Err(); err != nil {
		fkRows.Close()
		return nil, nil, err
	}
	fkRows.Close()

	fkColumns := map[string]ColumnRef{}
	for _, members := range byConstraint {
		if len(members) != 1 {
			continue // composite FK: omit entirely
		}
		m := members[0]
		fkColumns[m.from] = ColumnRef{Table: m.refTable, Column: m.to}
	}
	return pkColumns, fkColumns, nil
}

func (c *SQLiteSource) Engine() Engine { return EngineSQLite }

func (c *SQLiteSource) ListSchemas(ctx context.Context) (SchemaListing, error) {
	def := onlySchema
	return newSchemaListing([]string{onlySchema}, &def), nil
}

func (c *SQLiteSource) ListTables(ctx context.Context, schema *string) ([]TableInfo, error) {
	if err := checkSchema(schema); err != nil {
		return nil, err
	}
	// No obj_description equivalent in SQLite — comments unsupported.
	conn, err := c.conn(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	return c.listedTablesOn(ctx, conn)
}

func (c *SQLiteSource) TableCounts(ctx context.Context, schema *string) ([]CountEntry, error) {
	if err := checkSchema(schema); err != nil {
		return nil, err
	}
	conn, err := c.conn(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	names, err := c.allowedTablesOn(ctx, conn)
	if err != nil {
		return nil, err
	}
	// SQLite has no reltuples-equivalent catalog estimate; -1 is the
	// documented "no estimate" sentinel (spec/protocol.md §5.3) rather
	// than a per-table COUNT(*) scan. See docs/adapter-decisions.md.
	out := make([]CountEntry, len(names))
	for i, name := range names {
		out[i] = CountEntry{Table: name, ApproxRows: -1}
	}
	return out, nil
}

func (c *SQLiteSource) QueryTable(ctx context.Context, schema *string, table string, opts QueryOpts) (TableData, error) {
	if err := checkSchema(schema); err != nil {
		return TableData{}, err
	}
	conn, err := c.conn(ctx)
	if err != nil {
		return TableData{}, err
	}
	defer conn.Close()
	realTable, err := c.requireTableOn(ctx, conn, table)
	if err != nil {
		return TableData{}, err
	}

	// The join route's lookup, so both routes report the same columns; its
	// names are the live catalog's, so they also serve as the allow-list.
	meta, err := c.tableMeta(ctx, conn, realTable)
	if err != nil {
		return TableData{}, err
	}
	columns := meta.columnInfos()
	columnNames := meta.columnNames()
	plan, err := planTable(meta, opts)
	if err != nil {
		return TableData{}, err
	}
	// The statement is built from catalog names and generated aliases only;
	// every value is a bound ? parameter.
	body, filterValues := buildJoinSelect(plan, sqliteJoinDialect)
	query := "select " + body
	args := make([]interface{}, 0, len(filterValues)+2)
	for _, v := range filterValues {
		args = append(args, v)
	}
	args = append(args, opts.Limit, opts.Offset)

	queryCtx, queryCancel := c.bounded(ctx)
	defer queryCancel()
	rows, err := conn.QueryContext(queryCtx, query, args...)
	if err != nil {
		return TableData{}, sqliteQueryError(err, plan.compares())
	}
	defer rows.Close()

	out, err := scanLabeledRows(rows, columnNames)
	if err != nil {
		return TableData{}, sqliteQueryError(err, plan.compares())
	}

	return TableData{
		Columns: columns,
		Rows:    out,
		// No reltuples-equivalent estimate to read; -1 is the documented
		// "no estimate" sentinel (spec/protocol.md §5.4.4), not a live
		// COUNT(*) scan.
		TotalApprox: -1,
	}, nil
}

func (c *SQLiteSource) CommonValues(ctx context.Context, schema *string, table, column string) ([]CommonValueEntry, error) {
	if err := checkSchema(schema); err != nil {
		return nil, err
	}
	conn, err := c.conn(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	realTable, err := c.requireTableOn(ctx, conn, table)
	if err != nil {
		return nil, err
	}
	columns, err := c.allowedColumnsOn(ctx, conn, realTable)
	if err != nil {
		return nil, err
	}
	if _, err := requireExact(columns, column, NotAllowedColumn); err != nil {
		return nil, err
	}
	// No pg_stats equivalent to read; an empty list is the documented "no
	// statistics available" answer (spec/protocol.md §5.5), not a live
	// GROUP BY scan. See docs/adapter-decisions.md.
	return []CommonValueEntry{}, nil
}

// foreignKeyRowsOn lists one row per column pair of every foreign key between
// two listed tables, or only of those to target.
//
// The pragma gives the target's table and column as the DDL wrote them, in any
// case, so both are matched to the catalog without case and reported in its
// spelling. Both ends must be ordinary tables: a key to a view, a virtual table,
// a shadow table or a missing table is left out, and so is a shadow table's own.
//
// "REFERENCES parent" with no column list means the parent's primary key, and
// the pragma reports "to" as NULL for it. pk is a column's 1-indexed position
// in that key, matching the 0-indexed fkl.seq. 'rowid' covers a parent with no
// declared primary key.
//
// cross join fixes the order: SQLite's planner otherwise scans every table
// pair, which takes seconds on a few thousand tables.
func foreignKeyRowsOn(ctx context.Context, q queryer, target *string) ([]ForeignKey, error) {
	rows, err := q.QueryContext(ctx,
		`select m.name, fkl.id, t.name, fkl."from", coalesce(c.name, fkl."to", 'rowid')
		 from sqlite_master m
		 cross join pragma_foreign_key_list(m.name) fkl
		 cross join sqlite_master t on t.name = fkl."table" collate nocase
		 left join pragma_table_xinfo(t.name) c
		   on case when fkl."to" is null then c.pk = fkl.seq + 1
		           else c.name = fkl."to" collate nocase end
		 where m.type = 'table' and m.name not like 'sqlite\_%' escape '\'
		   and m.name in (select name from pragma_table_list
		                  where schema = 'main' and type = 'table')
		   and t.type = 'table' and t.name not like 'sqlite\_%' escape '\'
		   and t.name in (select name from pragma_table_list
		                  where schema = 'main' and type = 'table')
		   and (? is null or t.name = ?)
		 order by m.name, fkl.id, fkl.seq`, target, target)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var keys []ForeignKey
	for rows.Next() {
		var key ForeignKey
		var id int64
		var pair ColumnPair
		if err := rows.Scan(&key.Table, &id, &key.References.Table, &pair.From, &pair.To); err != nil {
			return nil, err
		}
		// SQLite FKs are unnamed; fk_<id> is a per-table-stable synthetic
		// label (spec/protocol.md §5.9 permits this).
		key.Constraint = fmt.Sprintf("fk_%d", id)
		key.Columns = []ColumnPair{pair}
		keys = append(keys, key)
	}
	return keys, rows.Err()
}

// ReferencedBy serves GET /api/tables/referenced-by (spec/protocol.md §5.9).
func (c *SQLiteSource) ReferencedBy(ctx context.Context, schema *string, table string) ([]ReferencedByEntry, error) {
	if err := checkSchema(schema); err != nil {
		return nil, err
	}
	conn, err := c.conn(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	allowed, err := c.allowedTablesOn(ctx, conn)
	if err != nil {
		return nil, err
	}
	if _, err := requireExact(allowed, table, NotAllowedTable); err != nil {
		return nil, err
	}

	qctx, cancel := c.bounded(ctx)
	defer cancel()
	keys, err := foreignKeyRowsOn(qctx, conn, &table)
	if err != nil {
		return nil, err
	}
	mapped := make([]ReferencedByEntry, len(keys))
	for i, k := range keys {
		mapped[i] = ReferencedByEntry{Table: k.Table, Constraint: k.Constraint, Columns: k.Columns}
	}
	return groupReferencedBy(mapped), nil
}

// ForeignKeys serves GET /api/foreign-keys (spec/protocol.md §5.14).
func (c *SQLiteSource) ForeignKeys(ctx context.Context, schema *string) ([]ForeignKey, error) {
	if err := checkSchema(schema); err != nil {
		return nil, err
	}
	conn, err := c.conn(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	qctx, cancel := c.bounded(ctx)
	defer cancel()
	keys, err := foreignKeyRowsOn(qctx, conn, nil)
	if err != nil {
		return nil, err
	}
	return groupForeignKeys(keys), nil
}

// partialIndexPredicate returns the text after a CREATE INDEX statement's
// top-level WHERE, ignoring quoted text and anything inside parentheses
// (the column list and expression key parts). Only called for indexes
// pragma_index_list flags as partial.
func partialIndexPredicate(sqlText string) (string, bool) {
	var quote byte
	depth := 0
	for i := 0; i < len(sqlText); i++ {
		b := sqlText[i]
		if quote != 0 {
			if b == quote {
				quote = 0
			}
			continue
		}
		switch b {
		case '\'', '"', '`':
			quote = b
		case '[':
			quote = ']'
		case '(':
			depth++
		case ')':
			depth--
		default:
			if depth != 0 || !isASCIISpace(b) {
				continue
			}
			rest := sqlText[i+1:]
			if len(rest) > 5 && strings.EqualFold(rest[:5], "where") && (isASCIISpace(rest[5]) || rest[5] == '(') {
				return strings.TrimSpace(rest[5:]), true
			}
		}
	}
	return "", false
}

func isASCIISpace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\n' || b == '\r' || b == '\f' || b == '\v'
}

// Structure serves GET /api/tables/structure (spec/protocol.md §5.10).
func (c *SQLiteSource) Structure(ctx context.Context, schema *string, table string) (Structure, error) {
	if err := checkSchema(schema); err != nil {
		return Structure{}, err
	}
	conn, err := c.conn(ctx)
	if err != nil {
		return Structure{}, err
	}
	defer conn.Close()
	if _, err := c.requireTableOn(ctx, conn, table); err != nil {
		return Structure{}, err
	}

	qctx, cancel := c.bounded(ctx)
	defer cancel()
	out := newStructure()

	// key = 1 drops trailing rowid/auxiliary entries. An expression key
	// part has a NULL name and no recoverable text.
	rows, err := conn.QueryContext(qctx,
		`select il.name, il."unique", il.origin, il.partial, ix.name
		 from pragma_index_list(?) il
		 join pragma_index_xinfo(il.name) ix
		 where ix.key = 1
		 order by il.name, ix.seqno`, table)
	if err != nil {
		return Structure{}, err
	}
	partial := map[string]bool{}
	uniqueOrigin := map[string]bool{}
	for rows.Next() {
		var name, origin string
		var unique, isPartial int64
		var column sql.NullString
		if err := rows.Scan(&name, &unique, &origin, &isPartial, &column); err != nil {
			rows.Close()
			return Structure{}, err
		}
		col := column.String
		if !column.Valid {
			col = "<expression>"
		}
		uniqueOrigin[name] = origin == "u"
		partial[name] = isPartial != 0
		out.Indexes = append(out.Indexes, IndexInfo{
			Name: name, Columns: []string{col}, Unique: unique != 0, Method: "btree",
		})
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return Structure{}, err
	}
	out.Indexes = mergeRuns(out.Indexes, sameIndex, mergeIndex)

	rows, err = conn.QueryContext(qctx,
		`select name, sql from sqlite_master where type = 'index' and tbl_name = ?`, table)
	if err != nil {
		return Structure{}, err
	}
	sqlOf := map[string]string{}
	for rows.Next() {
		var name string
		var text sql.NullString
		if err := rows.Scan(&name, &text); err != nil {
			rows.Close()
			return Structure{}, err
		}
		if text.Valid {
			sqlOf[name] = text.String
		}
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return Structure{}, err
	}
	for i := range out.Indexes {
		idx := &out.Indexes[i]
		if partial[idx.Name] {
			if p, ok := partialIndexPredicate(sqlOf[idx.Name]); ok {
				idx.Predicate = p
			}
		}
		if uniqueOrigin[idx.Name] {
			out.Constraints.Unique = append(out.Constraints.Unique, ConstraintUnique{Name: idx.Name, Columns: idx.Columns})
		}
	}

	pk, err := queryStrings(qctx, conn, c.timeout,
		`select name from pragma_table_info(?) where pk > 0 order by pk`, table)
	if err != nil {
		return Structure{}, mapUnresolvedView(err, table)
	}
	if len(pk) > 0 {
		out.Constraints.PrimaryKey = &ConstraintPK{Columns: pk}
	}

	// Names come from the catalog as in foreignKeyRowsOn, but a key it leaves out
	// stays here, named as in its DDL: spec/protocol.md §5.10 omits no key.
	rows, err = conn.QueryContext(qctx,
		`select fkl.id, coalesce(t.name, fkl."table"), fkl."from",
		        coalesce(c.name, fkl."to", 'rowid'), fkl.on_delete, fkl.on_update
		 from pragma_foreign_key_list(?) fkl
		 left join sqlite_master t on t.name = fkl."table" collate nocase
		   and t.type = 'table' and t.name not like 'sqlite\_%' escape '\'
		   and t.name in (select name from pragma_table_list
		                  where schema = 'main' and type = 'table')
		 left join pragma_table_xinfo(t.name) c
		   on case when fkl."to" is null then c.pk = fkl.seq + 1
		           else c.name = fkl."to" collate nocase end
		 order by fkl.id, fkl.seq`, table)
	if err != nil {
		return Structure{}, err
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var refTable, from, to, del, upd string
		if err := rows.Scan(&id, &refTable, &from, &to, &del, &upd); err != nil {
			return Structure{}, err
		}
		out.Constraints.ForeignKeys = append(out.Constraints.ForeignKeys, ConstraintFK{
			Name: fmt.Sprintf("fk_%d", id), Table: refTable,
			Columns:  []ColumnPair{{From: from, To: to}},
			OnDelete: strings.ToUpper(del), OnUpdate: strings.ToUpper(upd),
		})
	}
	if err := rows.Err(); err != nil {
		return Structure{}, err
	}
	out.Constraints.ForeignKeys = mergeRuns(out.Constraints.ForeignKeys, sameFK, mergeFK)
	return out, nil
}
