//go:build mysql

package ashurbanipal

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-sql-driver/mysql"
)

// mysqlVariant selects fork-specific query timeout syntax (`spec/protocol.md` §6).
type mysqlVariant int

const (
	variantMySQL mysqlVariant = iota
	variantMariaDB
)

// MariaDB before 12.0 ignores MySQL timeout hints, so it needs a statement wrapper
// (`spec/protocol.md` §6).
func timedSelect(variant mysqlVariant, timeoutSecs int, body string) string {
	if variant == variantMariaDB {
		return fmt.Sprintf("set statement max_statement_time=%d for select %s", timeoutSecs, body)
	}
	return fmt.Sprintf("select /*+ MAX_EXECUTION_TIME(%d) */ %s", timeoutSecs*1000, body)
}

// quoteIdentMySQL backtick-escapes live-catalog identifiers (`spec/protocol.md` §5).
func quoteIdentMySQL(s string) string {
	return "`" + strings.ReplaceAll(s, "`", "``") + "`"
}

// MySQLSource implements the MySQL backend (`spec/protocol.md` §5).
type MySQLSource struct {
	db         *sql.DB
	timeoutSec int
	timeout    time.Duration

	mu      sync.Mutex
	variant *mysqlVariant // nil until successfully detected
}

// NewMySQLSource browses the MySQL or MariaDB databases db's user can read.
// Every query is bounded by queryTimeoutSecs (`spec/protocol.md` §6); below 1
// means the default.
func NewMySQLSource(db *sql.DB, queryTimeoutSecs int) *MySQLSource {
	queryTimeoutSecs = effectiveQueryTimeoutSecs(queryTimeoutSecs)
	return &MySQLSource{
		db:         db,
		timeoutSec: queryTimeoutSecs,
		timeout:    time.Duration(queryTimeoutSecs) * time.Second,
	}
}

var _ DbSource = (*MySQLSource)(nil)

func init() {
	// 3024: MySQL's MAX_EXECUTION_TIME; 1969: MariaDB's max_statement_time.
	registerTimeoutDetector(func(err error) bool {
		var myErr *mysql.MySQLError
		return errors.As(err, &myErr) && (myErr.Number == 3024 || myErr.Number == 1969)
	})
}

// mysqlComparesBare: a utf8mb4 text, ENUM or SET column compares as stored
// for every op, so its own collation decides case, and a UUID column for all
// but LIKE/ILIKE. Any other charset keeps the text cast, since a value it
// cannot store would be a database error (spec/protocol.md §5.4.2).
func mysqlComparesBare(col colMeta, op string) bool {
	utf8mb4 := col.collation != nil && strings.HasPrefix(*col.collation, "utf8mb4")
	switch col.class.kind {
	case classText.kind, "enum":
		return utf8mb4
	case classUUID.kind:
		return !opIsPattern(op)
	}
	return utf8mb4 && strings.HasPrefix(col.typeName, "set(")
}

var mysqlJoinDialect = joinDialect{
	quote:        quoteIdentMySQL,
	render:       mysqlRender,
	castParam:    mysqlCastParam,
	numbered:     false,
	ilike:        ilikeLoweredLike,
	comparesBare: mysqlComparesBare,
	page:         pageKeyFirst,
	jsonPath:     mysqlJSONPath,
	// MySQL doesn't treat `group is null` as grouped when group is an
	// expression, as for a vector (error 1055), so the groups are
	// ordered and cut one level out, by g0.k.
	// Ties sort by g0.o, a prefix of the group, where the column sortsByPrefix.
	valueCounts: func(group, _, sortTie, value, fromWhere string) string {
		tieSelect, tieCarry, tie := "", "", "k"
		if sortTie != "" {
			tieSelect, tieCarry, tie = ", "+sortTie+" as o", ", g0.o", "o"
		}
		return fmt.Sprintf(`%[2]s as v, n, group_count, total from (select g0.k%[6]s, g0.n, g0.group_count, g0.total `+
			`from (select %[1]s as k%[5]s, count(*) as n, count(*) over () as group_count, `+
			`cast(sum(count(*)) over () as signed) as total %[3]s group by %[1]s) g0 `+
			`order by g0.n desc, g0.k is null, g0.%[7]s limit %[4]d) g `+
			`order by n desc, g.k is null, g.%[7]s`,
			group, value, fromWhere, valueCountsLimit, tieSelect, tieCarry, tie)
	},
}

// mysqlBitDigits is a BIT column's cast target, which mysqlCastParam spells:
// not an SQL type, so no other column's cast can be read as binary digits.
const mysqlBitDigits = "bit digits"

func mysqlCastParam(p, target string) string {
	if target == mysqlBitDigits {
		return "CAST(CONV(" + p + ", 2, 10) AS UNSIGNED)"
	}
	return "CAST(" + p + " AS " + target + ")"
}

// mysqlSortsByPrefix reports a text or blob, which MySQL sorts by its whole
// value. json is left out: a prefix would sort it as text.
func mysqlSortsByPrefix(dataType string) bool {
	switch strings.ToLower(dataType) {
	case "tinytext", "text", "mediumtext", "longtext", "tinyblob", "blob", "mediumblob", "longblob":
		return true
	}
	return false
}

// mysqlRender: ST_AsWKT and VEC_ToText return utf8mb3; the outer cast reads
// every rendering in the connection's character set, as a plain cell is.
func mysqlRender(c string, r cellRender) string {
	if r < 0 { // renderMySQLBits
		return fmt.Sprintf("CAST(LPAD(BIN(%s + 0), %d, '0') AS CHAR)", c, -r)
	}
	text := c
	switch r {
	case renderMySQLFloat:
		// 257 characters: a sign, a DOUBLE(255,30)'s 255 digits and the point.
		return "CAST(" + c + " AS CHAR(257))"
	case renderWKT:
		text = "CASE WHEN ST_SRID(" + c + ") = 0 THEN ST_AsWKT(" + c + ") " +
			"ELSE CONCAT('SRID=', ST_SRID(" + c + "), ';', ST_AsWKT(" + c + ")) END"
	case renderMariaDBVector:
		text = "VEC_ToText(" + c + ")"
	case renderMySQLVector:
		text = "VECTOR_TO_STRING(" + c + ")"
	case renderHex:
		// CHAR(92) is \, which a literal can't spell in every sql_mode. HEX
		// gives NULL past max_allowed_packet.
		text = "CASE WHEN " + c + " IS NOT NULL THEN COALESCE(CONCAT(CHAR(92 USING utf8mb4), 'x', " +
			"LOWER(HEX(" + c + "))), '<undecodable>') END"
	}
	return "CAST(" + text + " AS CHAR)"
}

// mysqlBitWidth is the n of a bit(n) COLUMN_TYPE; 64, the widest, if it can't
// be read, since LPAD cuts longer text.
func mysqlBitWidth(columnType string) int {
	digits := strings.TrimSuffix(strings.TrimPrefix(columnType, "bit("), ")")
	if n, err := strconv.Atoi(digits); err == nil && n >= 1 && n <= 64 {
		return n
	}
	return 64
}

// mysqlColumnRender picks a rendering for the types a plain CAST(… AS CHAR)
// can't read: MariaDB refuses them (error 4079) or replaces bytes with ?, and
// MySQL returns NULL (spec/protocol.md §5.4.3).
func mysqlColumnRender(dataType, columnType string, variant mysqlVariant) cellRender {
	switch strings.ToLower(dataType) {
	case "geometry", "point", "linestring", "polygon", "multipoint", "multilinestring",
		"multipolygon", "geometrycollection", "geomcollection":
		return renderWKT
	case "vector":
		if variant == variantMariaDB {
			return renderMariaDBVector
		}
		return renderMySQLVector
	case "float", "double":
		return renderMySQLFloat
	case "bit":
		return renderMySQLBits(mysqlBitWidth(columnType))
	case "binary", "varbinary", "tinyblob", "blob", "mediumblob", "longblob":
		return renderHex
	}
	return renderCast
}

// mysqlJSONPath: only JSON_EXTRACT takes a bound path; the CASE maps a JSON
// null to SQL NULL, with CONVERT for MariaDB's collation check. Left uncast so
// the utf8mb4_bin text compares case-sensitively.
func mysqlJSONPath(expr string, path []PathStep, bind func(string) string) string {
	p := jsonPathString(path)
	first, second := bind(p), bind(p)
	return "CASE WHEN JSON_TYPE(JSON_EXTRACT(" + expr + ", " + first + ")) = CONVERT('NULL' USING utf8mb4) " +
		"THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(" + expr + ", " + second + ")) END"
}

// mysqlTypedCompare is the typed filter comparison for an
// information_schema.COLUMNS.DATA_TYPE (spec/protocol.md §5.4.2); the casts
// are in docs/adapter-decisions.md §5.4.2.
func mysqlTypedCompare(dataType, columnType string) *typedCompare {
	switch strings.ToLower(dataType) {
	case "tinyint", "smallint", "mediumint", "int", "integer", "bigint", "decimal", "numeric":
		// A tinyint(1) is MySQL's BOOLEAN.
		boolWords := strings.HasPrefix(strings.ToLower(columnType), "tinyint(1)")
		return &typedCompare{form: formMysqlDecimal, cast: "DECIMAL(65,30)", boolWords: boolWords}
	case "float":
		return &typedCompare{form: formMysqlFloat, cast: "FLOAT"}
	case "double":
		return &typedCompare{form: formMysqlFloat, cast: "DOUBLE"}
	case "date":
		return &typedCompare{form: formMysqlDate, cast: ""}
	case "datetime", "timestamp":
		return &typedCompare{form: formMysqlDatetime, cast: ""}
	case "time":
		return &typedCompare{form: formMysqlTime, cast: ""}
	case "bit":
		// Some frameworks store a boolean as bit(1).
		return &typedCompare{form: formMysqlBits, cast: mysqlBitDigits, boolWords: strings.EqualFold(columnType, "bit(1)")}
	case "binary", "varbinary", "tinyblob", "blob", "mediumblob", "longblob":
		return &typedCompare{form: formHex, bindsBytes: true}
	}
	return nil
}

// mysqlEnumLabels reads an ENUM's labels from its COLUMN_TYPE, enum('a','b');
// nil if it can't be read, so the value is not checked.
func mysqlEnumLabels(dataType, columnType string, collation *string) *enumLabels {
	if !strings.EqualFold(dataType, "enum") {
		return nil
	}
	body, ok := strings.CutPrefix(columnType, "enum(")
	if !ok {
		return nil
	}
	body, ok = strings.CutSuffix(body, ")")
	if !ok {
		return nil
	}
	// MySQL stores '' for a value no label matched, and renders it so.
	labels := []string{""}
	r := []rune(body)
	for i := 0; ; {
		if i >= len(r) || r[i] != '\'' {
			return nil
		}
		i++
		var label strings.Builder
		for {
			if i >= len(r) {
				return nil
			}
			if r[i] == '\'' {
				if i+1 < len(r) && r[i+1] == '\'' {
					label.WriteRune('\'')
					i += 2
					continue
				}
				i++
				break
			}
			label.WriteRune(r[i])
			i++
		}
		labels = append(labels, label.String())
		if i == len(r) {
			return &enumLabels{labels: labels, foldCase: collation != nil && strings.HasSuffix(*collation, "_ci")}
		}
		if r[i] != ',' {
			return nil
		}
		i++
	}
}

// mysqlColumnClass maps information_schema types to spec/protocol.md
// §5.11.2 classes (docs/adapter-decisions.md §5.11).
func mysqlColumnClass(dataType, columnType string) columnClass {
	if c, ok := typedClass(mysqlTypedCompare(dataType, columnType)); ok {
		return c
	}
	switch strings.ToLower(dataType) {
	case "char", "varchar", "tinytext", "text", "mediumtext", "longtext":
		return classText
	case "uuid":
		return classUUID
	case "enum":
		return classEnum(columnType)
	case "json":
		return classJSON
	}
	return classOther
}

func (c *MySQLSource) bounded(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, c.timeout)
}

// variantOf caches whether SELECT VERSION() contains MariaDB (`spec/protocol.md` §6).
func (c *MySQLSource) variantOf(ctx context.Context) (mysqlVariant, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.variant != nil {
		return *c.variant, nil
	}
	qctx, cancel := c.bounded(ctx)
	defer cancel()
	var version string
	if err := c.db.QueryRowContext(qctx, "select version()").Scan(&version); err != nil {
		return 0, err
	}
	v := variantMySQL
	if strings.Contains(strings.ToLower(version), "mariadb") {
		v = variantMariaDB
	}
	c.variant = &v
	return v, nil
}

// pinnedTx keeps schema resolution on one connection (`spec/protocol.md` §5).
func (c *MySQLSource) pinnedTx(ctx context.Context) (*sql.Tx, error) {
	return c.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
}

// selectStrings runs a one-text-column catalog select under both the client
// deadline and the server-side statement limit.
func (c *MySQLSource) selectStrings(ctx context.Context, tx queryer, variant mysqlVariant, body string, args ...any) ([]string, error) {
	return queryStrings(ctx, tx, c.timeout, timedSelect(variant, c.timeoutSec, body), args...)
}

func (c *MySQLSource) allowedSchemasInTx(ctx context.Context, tx queryer, variant mysqlVariant) ([]string, error) {
	return c.selectStrings(ctx, tx, variant,
		`schema_name from information_schema.schemata
		 where schema_name not in ('mysql', 'information_schema', 'performance_schema', 'sys')
		 order by cast(schema_name as binary)`)
}

// defaultSchemaInTx is nil when the connection names no database.
func (c *MySQLSource) defaultSchemaInTx(ctx context.Context, tx queryer, variant mysqlVariant) (*string, error) {
	ctx, cancel := c.bounded(ctx)
	defer cancel()
	// database/sql scans NULL into a nil *string.
	var name *string
	if err := tx.QueryRowContext(ctx, timedSelect(variant, c.timeoutSec, "database()")).Scan(&name); err != nil {
		return nil, err
	}
	return name, nil
}

// resolveSchemaInTx reads the connection's default database (`spec/protocol.md` §5).
func (c *MySQLSource) resolveSchemaInTx(ctx context.Context, tx queryer, variant mysqlVariant, requested *string) (string, error) {
	schemas, err := c.allowedSchemasInTx(ctx, tx, variant)
	if err != nil {
		return "", err
	}
	return c.resolveSchemaAmong(ctx, tx, variant, schemas, requested)
}

// resolveSchemaAmong is resolveSchemaInTx against a schema list already
// fetched in this transaction.
func (c *MySQLSource) resolveSchemaAmong(ctx context.Context, tx queryer, variant mysqlVariant, schemas []string, requested *string) (string, error) {
	return pickSchema(schemas, requested, func() (*string, error) { return c.defaultSchemaInTx(ctx, tx, variant) })
}

// mysqlListedTableTypeSQL is the relations GET /api/tables lists, and so the
// allow-list every route checks (spec/protocol.md §5.2): base tables and views.
const mysqlListedTableTypeSQL = `table_type in ('BASE TABLE', 'SYSTEM VERSIONED', 'VIEW')`

func (c *MySQLSource) allowedTablesInTx(ctx context.Context, tx queryer, variant mysqlVariant, schema string) ([]string, error) {
	return c.selectStrings(ctx, tx, variant,
		`table_name from information_schema.tables
		 where table_schema = ? and `+mysqlListedTableTypeSQL+`
		 order by cast(table_name as binary)`, schema)
}

func (c *MySQLSource) allowedColumnsInTx(ctx context.Context, tx queryer, variant mysqlVariant, schema, table string) ([]string, error) {
	columns, err := c.selectStrings(ctx, tx, variant,
		`column_name from information_schema.columns
		 where table_schema = ? and table_name = ?
		 order by ordinal_position`, schema, table)
	// Every table has a column; see tableMeta.
	if err == nil && len(columns) == 0 {
		return nil, &NotAllowedError{Kind: NotAllowedNotReadable, What: fmt.Sprintf("table %q", table)}
	}
	return columns, err
}

type mysqlFKCandidate struct {
	column                         string
	refSchema, refTable, refColumn sql.NullString
}

// keyMetadataInTx reads key_column_usage alone: MariaDB hides
// table_constraints from a SELECT-only role. A primary key is always named
// PRIMARY; composite FKs are omitted (`spec/protocol.md` §5.4.1).
func (c *MySQLSource) keyMetadataInTx(ctx context.Context, tx queryer, variant mysqlVariant, schema, table string) (map[string]bool, map[string]ColumnRef, error) {
	ctx, cancel := c.bounded(ctx)
	defer cancel()
	rows, err := tx.QueryContext(ctx, timedSelect(variant, c.timeoutSec,
		`kcu.constraint_name,
		        case when kcu.referenced_table_name is not null then 'FOREIGN KEY' else 'PRIMARY KEY' end,
		        kcu.column_name, kcu.referenced_table_schema, kcu.referenced_table_name, kcu.referenced_column_name
		 from information_schema.key_column_usage kcu
		 where kcu.table_schema = ?
		   and kcu.table_name = ?
		   and (kcu.constraint_name = 'PRIMARY' or kcu.referenced_table_name is not null)`), schema, table)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()

	pkColumns := map[string]bool{}
	fkCandidates := map[string][]mysqlFKCandidate{}
	for rows.Next() {
		var constraintName, constraintType, columnName string
		var refSchema, refTable, refColumn sql.NullString
		if err := rows.Scan(&constraintName, &constraintType, &columnName, &refSchema, &refTable, &refColumn); err != nil {
			return nil, nil, err
		}
		switch constraintType {
		case "PRIMARY KEY":
			pkColumns[columnName] = true
		case "FOREIGN KEY":
			fkCandidates[constraintName] = append(fkCandidates[constraintName], mysqlFKCandidate{
				column: columnName, refSchema: refSchema, refTable: refTable, refColumn: refColumn,
			})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}

	fkColumns := map[string]ColumnRef{}
	for _, members := range fkCandidates {
		distinct := map[string]bool{}
		for _, m := range members {
			distinct[m.column] = true
		}
		if len(distinct) != 1 {
			continue // composite FK: omit entirely
		}
		first := members[0]
		if first.refSchema.Valid && first.refTable.Valid && first.refColumn.Valid {
			ref := ColumnRef{Table: first.refTable.String, Column: first.refColumn.String}
			if first.refSchema.String != schema {
				ref.Schema = first.refSchema.String
			}
			fkColumns[first.column] = ref
		}
	}
	return pkColumns, fkColumns, nil
}

// mariadbJSONColumnsSQL matches the column-level check MariaDB adds to every
// JSON column exactly, so a user's own json_valid check on another column
// doesn't count.
const mariadbJSONColumnsSQL = "constraint_name from information_schema.check_constraints " +
	"where constraint_schema = ? and table_name = ? " +
	"and check_clause = concat('json_valid(`', replace(constraint_name, '`', '``'), '`)')"

// mariadbJSONColumns names the JSON columns of table: MariaDB has no JSON
// type, so a JSON column is longtext guarded by a json_valid column check.
func (c *MySQLSource) mariadbJSONColumns(ctx context.Context, tx queryer, variant mysqlVariant, schema, table string) (map[string]bool, error) {
	out := map[string]bool{}
	if variant != variantMariaDB {
		return out, nil
	}
	names, err := c.selectStrings(ctx, tx, variant, mariadbJSONColumnsSQL, schema, table)
	if err != nil {
		return nil, err
	}
	for _, name := range names {
		out[name] = true
	}
	return out, nil
}

func (c *MySQLSource) tableMeta(ctx context.Context, tx queryer, variant mysqlVariant, schema, table string) (tableMeta, error) {
	jsonColumns, err := c.mariadbJSONColumns(ctx, tx, variant, schema, table)
	if err != nil {
		return tableMeta{}, err
	}
	metaCtx, cancel := c.bounded(ctx)
	defer cancel()
	rows, err := tx.QueryContext(metaCtx, timedSelect(variant, c.timeoutSec,
		`column_name, data_type, column_comment, collation_name, column_type
		 from information_schema.columns
		 where table_schema = ? and table_name = ?
		 order by ordinal_position`), schema, table)
	if err != nil {
		return tableMeta{}, err
	}
	meta := tableMeta{schema: schema, name: table}
	for rows.Next() {
		var name, dataType, comment, columnType string
		var collation sql.NullString
		if err := rows.Scan(&name, &dataType, &comment, &collation, &columnType); err != nil {
			rows.Close()
			return tableMeta{}, err
		}
		// column_type keeps what data_type drops: tinyint(1), int unsigned, an enum's members.
		col := colMeta{
			name: name, typeName: columnType, class: mysqlColumnClass(dataType, columnType),
			render: mysqlColumnRender(dataType, columnType, variant), compare: mysqlTypedCompare(dataType, columnType), comment: comment,
			sortsByPrefix: mysqlSortsByPrefix(dataType),
		}
		if jsonColumns[name] {
			col.typeName, col.class, col.compare = "json", classJSON, nil
		}
		if collation.Valid {
			cl := collation.String
			col.collation = &cl
		}
		col.labels = mysqlEnumLabels(dataType, columnType, col.collation)
		meta.columns = append(meta.columns, col)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return tableMeta{}, err
	}
	rows.Close()
	// Every table has a column, so none means a view whose definition no
	// longer resolves, or a table the role holds no column privilege on.
	if len(meta.columns) == 0 {
		return tableMeta{}, &NotAllowedError{Kind: NotAllowedNotReadable, What: fmt.Sprintf("table %q", table)}
	}

	pk, fk, err := c.keyMetadataInTx(ctx, tx, variant, schema, table)
	if err != nil {
		return tableMeta{}, err
	}
	for i := range meta.columns {
		col := &meta.columns[i]
		col.key, col.references = joinKeyOf(col.name, pk, fk)
	}
	keys, err := c.uniqueKeys(metaCtx, tx, variant, schema, table)
	if err != nil {
		return tableMeta{}, err
	}
	meta.orderKeys = tieBreakKeys(meta.columns, keys)
	return meta, nil
}

// uniqueKeys lists the primary key and every unique index whose key parts are
// all plain NOT NULL columns. A functional key part has no column_name.
func (c *MySQLSource) uniqueKeys(ctx context.Context, tx queryer, variant mysqlVariant, schema, table string) ([]uniqueKey, error) {
	rows, err := tx.QueryContext(ctx, timedSelect(variant, c.timeoutSec,
		`index_name, column_name, nullable from information_schema.statistics
		 where table_schema = ? and table_name = ? and non_unique = 0
		 order by index_name, seq_in_index`), schema, table)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var parts []keyPart
	for rows.Next() {
		var index, nullable string
		var column sql.NullString
		if err := rows.Scan(&index, &column, &nullable); err != nil {
			return nil, err
		}
		parts = append(parts, keyPart{
			index: index, primary: index == "PRIMARY", column: column.String,
			usable: column.Valid && nullable != "YES",
		})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return groupUniqueKeys(parts), nil
}

// planJoinInTx resolves the request's schema and every table of spec on
// tx, then plans the join (spec/protocol.md §5.11.5).
func (c *MySQLSource) planJoinInTx(ctx context.Context, tx *sql.Tx, variant mysqlVariant, schema *string, spec JoinSpec, opts JoinOpts) (*joinPlan, string, error) {
	listed, err := c.allowedSchemasInTx(ctx, tx, variant)
	if err != nil {
		return nil, "", err
	}
	realSchema, err := c.resolveSchemaAmong(ctx, tx, variant, listed, schema)
	if err != nil {
		return nil, "", err
	}
	refs := spec.TableRefs()
	schemas, err := tableSchemas(refs, realSchema, listed)
	if err != nil {
		return nil, "", err
	}
	allowed := map[string][]string{}
	for _, s := range schemas {
		if _, ok := allowed[s]; !ok {
			if allowed[s], err = c.allowedTablesInTx(ctx, tx, variant, s); err != nil {
				return nil, "", err
			}
		}
	}
	metas := map[[2]string]tableMeta{}
	tables := make([]tableMeta, len(refs))
	for i, ref := range refs {
		key := [2]string{schemas[i], ref.Table}
		if _, ok := metas[key]; !ok {
			if _, ok := findExact(allowed[schemas[i]], ref.Table); !ok {
				return nil, "", badJoin("unknown table %q", ref.Table)
			}
			meta, err := c.tableMeta(ctx, tx, variant, schemas[i], ref.Table)
			if err != nil {
				return nil, "", err
			}
			metas[key] = meta
		}
		tables[i] = metas[key]
	}
	plan, err := planJoin(spec, tables, opts)
	if err != nil {
		return nil, "", err
	}
	return plan, realSchema, nil
}

// CountTable serves GET /api/tables/count (spec/protocol.md §5.12.1).
func (c *MySQLSource) CountTable(ctx context.Context, schema *string, table string, filter []Condition) (int64, error) {
	variant, err := c.variantOf(ctx)
	if err != nil {
		return 0, err
	}
	tx, err := c.pinnedTx(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	realSchema, err := c.resolveSchemaInTx(ctx, tx, variant, schema)
	if err != nil {
		return 0, err
	}
	tables, err := c.allowedTablesInTx(ctx, tx, variant, realSchema)
	if err != nil {
		return 0, err
	}
	realTable, err := requireExact(tables, table, NotAllowedTable)
	if err != nil {
		return 0, err
	}
	meta, err := c.tableMeta(ctx, tx, variant, realSchema, realTable)
	if err != nil {
		return 0, err
	}
	whereClause, values, err := tableWhereClause(filter, meta, mysqlJoinDialect, countFirstParam)
	if err != nil {
		return 0, err
	}
	// Identifiers are catalog-validated as in QueryTable; every value is a
	// bound ? parameter.
	body := fmt.Sprintf("count(*) from %s.%s%s", quoteIdentMySQL(realSchema), quoteIdentMySQL(realTable), whereClause)
	return c.scanCount(ctx, tx, timedSelect(variant, c.timeoutSec, body), values, realTable)
}

// CountJoin serves GET /api/tables/join/count (spec/protocol.md §5.12.2).
func (c *MySQLSource) CountJoin(ctx context.Context, schema *string, spec JoinSpec, filter []Condition) (int64, error) {
	variant, err := c.variantOf(ctx)
	if err != nil {
		return 0, err
	}
	tx, err := c.pinnedTx(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	plan, _, err := c.planJoinInTx(ctx, tx, variant, schema, spec, JoinOpts{Filter: filter})
	if err != nil {
		return 0, err
	}
	// Built from catalog names and generated aliases only.
	body, values := buildJoinCount(plan, mysqlJoinDialect)
	return c.scanCount(ctx, tx, timedSelect(variant, c.timeoutSec, body), values, spec.Table)
}

// ValueCounts serves GET /api/tables/value-counts (spec/protocol.md §5.13.1).
func (c *MySQLSource) ValueCounts(ctx context.Context, schema *string, table, column string, filter []Condition) (ValueCounts, error) {
	variant, err := c.variantOf(ctx)
	if err != nil {
		return ValueCounts{}, err
	}
	tx, err := c.pinnedTx(ctx)
	if err != nil {
		return ValueCounts{}, err
	}
	defer tx.Rollback()
	realSchema, err := c.resolveSchemaInTx(ctx, tx, variant, schema)
	if err != nil {
		return ValueCounts{}, err
	}
	tables, err := c.allowedTablesInTx(ctx, tx, variant, realSchema)
	if err != nil {
		return ValueCounts{}, err
	}
	realTable, err := requireExact(tables, table, NotAllowedTable)
	if err != nil {
		return ValueCounts{}, err
	}
	meta, err := c.tableMeta(ctx, tx, variant, realSchema, realTable)
	if err != nil {
		return ValueCounts{}, err
	}
	// Identifiers are catalog-validated as in QueryTable; every value is a
	// bound ? parameter.
	from := quoteIdentMySQL(realSchema) + "." + quoteIdentMySQL(realTable)
	body, values, err := buildTableValueCounts(meta, from, column, filter, mysqlJoinDialect)
	if err != nil {
		return ValueCounts{}, err
	}
	return c.scanValueCounts(ctx, tx, timedSelect(variant, c.timeoutSec, body), values, realTable)
}

// ValueCountsJoin serves GET /api/tables/join/value-counts (spec/protocol.md §5.13.2).
func (c *MySQLSource) ValueCountsJoin(ctx context.Context, schema *string, spec JoinSpec, columnJoin int, column string, filter []Condition) (ValueCounts, error) {
	variant, err := c.variantOf(ctx)
	if err != nil {
		return ValueCounts{}, err
	}
	tx, err := c.pinnedTx(ctx)
	if err != nil {
		return ValueCounts{}, err
	}
	defer tx.Rollback()
	plan, _, err := c.planJoinInTx(ctx, tx, variant, schema, spec, JoinOpts{Filter: filter})
	if err != nil {
		return ValueCounts{}, err
	}
	// Built from catalog names and generated aliases only.
	body, values, err := buildJoinValueCounts(plan, mysqlJoinDialect, columnJoin, column)
	if err != nil {
		return ValueCounts{}, err
	}
	return c.scanValueCounts(ctx, tx, timedSelect(variant, c.timeoutSec, body), values, spec.Table)
}

func (c *MySQLSource) scanValueCounts(ctx context.Context, tx *sql.Tx, query string, values []any, table string) (ValueCounts, error) {
	queryCtx, cancel := c.bounded(ctx)
	defer cancel()
	rows, err := tx.QueryContext(queryCtx, query, values...)
	if err != nil {
		return ValueCounts{}, mapSelectDeniedMySQL(err, table, len(values) > 0)
	}
	defer rows.Close()
	out, err := scanValueCounts(rows)
	if err != nil {
		return ValueCounts{}, mapSelectDeniedMySQL(err, table, len(values) > 0)
	}
	rows.Close()
	if err := tx.Commit(); err != nil {
		return ValueCounts{}, err
	}
	return out, nil
}

func (c *MySQLSource) scanCount(ctx context.Context, tx *sql.Tx, query string, values []any, table string) (int64, error) {
	queryCtx, cancel := c.bounded(ctx)
	defer cancel()
	var n int64
	if err := tx.QueryRowContext(queryCtx, query, values...).Scan(&n); err != nil {
		return 0, mapSelectDeniedMySQL(err, table, len(values) > 0)
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return n, nil
}

// QueryJoin serves GET /api/tables/join (spec/protocol.md §5.11): every
// lookup and the select run on one pinned transaction.
func (c *MySQLSource) QueryJoin(ctx context.Context, schema *string, spec JoinSpec, opts JoinOpts) (JoinData, error) {
	variant, err := c.variantOf(ctx)
	if err != nil {
		return JoinData{}, err
	}
	tx, err := c.pinnedTx(ctx)
	if err != nil {
		return JoinData{}, err
	}
	defer tx.Rollback()
	plan, realSchema, err := c.planJoinInTx(ctx, tx, variant, schema, spec, opts)
	if err != nil {
		return JoinData{}, err
	}

	// The statement is built from catalog names and generated aliases
	// only; every value is a bound ? parameter.
	body, values := buildJoinSelect(plan, mysqlJoinDialect)
	args := make([]interface{}, 0, len(values)+2)
	for _, v := range values {
		args = append(args, v)
	}
	args = append(args, opts.Limit+1, opts.Offset)
	queryCtx, queryCancel := c.bounded(ctx)
	defer queryCancel()
	rows, err := tx.QueryContext(queryCtx, timedSelect(variant, c.timeoutSec, body), args...)
	if err != nil {
		return JoinData{}, mapSelectDeniedMySQL(err, spec.Table, len(values) > 0)
	}
	defer rows.Close()
	out, hasMore, err := scanJoinPage(rows, plan.labels, opts.Limit)
	if err != nil {
		return JoinData{}, mapSelectDeniedMySQL(err, spec.Table, len(values) > 0)
	}
	rows.Close()
	if err := tx.Commit(); err != nil {
		return JoinData{}, err
	}
	return JoinData{Columns: plan.columnInfos(realSchema), Rows: out, HasMore: hasMore}, nil
}

// Engine reports mysql for MariaDB too (docs/adapter-decisions.md §5.8).
func (c *MySQLSource) Engine() Engine { return EngineMySQL }

func (c *MySQLSource) ListSchemas(ctx context.Context) (SchemaListing, error) {
	variant, err := c.variantOf(ctx)
	if err != nil {
		return SchemaListing{}, err
	}
	tx, err := c.pinnedTx(ctx)
	if err != nil {
		return SchemaListing{}, err
	}
	defer tx.Rollback()
	schemas, err := c.allowedSchemasInTx(ctx, tx, variant)
	if err != nil {
		return SchemaListing{}, err
	}
	def, err := c.defaultSchemaInTx(ctx, tx, variant)
	if err != nil {
		return SchemaListing{}, err
	}
	return newSchemaListing(schemas, def), tx.Commit()
}

func (c *MySQLSource) ListTables(ctx context.Context, schema *string) ([]TableInfo, error) {
	variant, err := c.variantOf(ctx)
	if err != nil {
		return nil, err
	}
	tx, err := c.pinnedTx(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	realSchema, err := c.resolveSchemaInTx(ctx, tx, variant, schema)
	if err != nil {
		return nil, err
	}

	qctx, cancel := c.bounded(ctx)
	defer cancel()
	rows, err := tx.QueryContext(qctx, timedSelect(variant, c.timeoutSec,
		// Byte order: MariaDB's catalog collation folds case, so _ sorts after letters.
		`table_name, table_type, table_comment from information_schema.tables
		 where table_schema = ? and `+mysqlListedTableTypeSQL+`
		 order by cast(table_name as binary)`), realSchema)
	if err != nil {
		return nil, err
	}
	var out []TableInfo
	for rows.Next() {
		var name, tableType, comment string
		if err := rows.Scan(&name, &tableType, &comment); err != nil {
			rows.Close()
			return nil, err
		}
		t := TableInfo{Name: name, Kind: KindTable}
		if tableType == "VIEW" {
			t.Kind = KindView
		}
		// Empty comments are omitted (`spec/protocol.md` §5.2). A view's
		// table_comment is the server's own text (VIEW, or an invalid-view
		// error), never a user comment.
		if comment != "" && t.Kind == KindTable {
			t.Comment = &comment
		}
		out = append(out, t)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()
	if out == nil {
		out = []TableInfo{}
	}
	return out, tx.Commit()
}

func (c *MySQLSource) TableCounts(ctx context.Context, schema *string) ([]CountEntry, error) {
	variant, err := c.variantOf(ctx)
	if err != nil {
		return nil, err
	}
	tx, err := c.pinnedTx(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	realSchema, err := c.resolveSchemaInTx(ctx, tx, variant, schema)
	if err != nil {
		return nil, err
	}

	qctx, cancel := c.bounded(ctx)
	defer cancel()
	// table_rows is a potentially stale InnoDB estimate (`spec/protocol.md` §5.3).
	rows, err := tx.QueryContext(qctx, timedSelect(variant, c.timeoutSec,
		`table_name, cast(table_rows as signed) from information_schema.tables
		 where table_schema = ? and `+mysqlListedTableTypeSQL+`
		 order by cast(table_name as binary)`), realSchema)
	if err != nil {
		return nil, err
	}
	var out []CountEntry
	for rows.Next() {
		var name string
		var count sql.NullInt64
		if err := rows.Scan(&name, &count); err != nil {
			rows.Close()
			return nil, err
		}
		entry := CountEntry{Table: name, ApproxRows: -1}
		// NULL means no estimate yet: emit -1 (`spec/protocol.md` §5.3).
		if count.Valid {
			entry.ApproxRows = count.Int64
		}
		out = append(out, entry)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()
	if out == nil {
		out = []CountEntry{}
	}
	return out, tx.Commit()
}

// mapSelectDeniedMySQL maps residual error 1142 to NotAllowed: MySQL has no
// SELECT privilege gate (`spec/protocol.md` §2). So is a view that no longer
// resolves (1356) or whose definer is gone (1449, reported as 1045 to a role
// without SET_USER_ID). A bad value in a filtered query (a cast out of range)
// is a FilterError.
func mapSelectDeniedMySQL(err error, table string, filtered bool) error {
	var myErr *mysql.MySQLError
	if errors.As(err, &myErr) {
		switch myErr.Number {
		case 1045, 1142, 1356, 1449:
			return &NotAllowedError{Kind: NotAllowedNotReadable, What: fmt.Sprintf("table %q", table)}
		}
		if filtered && isBadValueSQLState(string(myErr.SQLState[:])) {
			return filterErr("value invalid for this backend: %s", myErr.Message)
		}
	}
	return err
}

func (c *MySQLSource) QueryTable(ctx context.Context, schema *string, table string, opts QueryOpts) (TableData, error) {
	variant, err := c.variantOf(ctx)
	if err != nil {
		return TableData{}, err
	}
	tx, err := c.pinnedTx(ctx)
	if err != nil {
		return TableData{}, err
	}
	defer tx.Rollback()
	realSchema, err := c.resolveSchemaInTx(ctx, tx, variant, schema)
	if err != nil {
		return TableData{}, err
	}

	tables, err := c.allowedTablesInTx(ctx, tx, variant, realSchema)
	if err != nil {
		return TableData{}, err
	}
	realTable, err := requireExact(tables, table, NotAllowedTable)
	if err != nil {
		return TableData{}, err
	}

	// The join route's lookup, so both routes report the same columns; its
	// names are the live catalog's, so they also serve as the allow-list.
	meta, err := c.tableMeta(ctx, tx, variant, realSchema, realTable)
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
	body, filterValues := buildJoinSelect(plan, mysqlJoinDialect)
	query := timedSelect(variant, c.timeoutSec, body)
	args := make([]interface{}, 0, len(filterValues)+2)
	for _, v := range filterValues {
		args = append(args, v)
	}
	args = append(args, opts.Limit, opts.Offset)

	queryCtx, queryCancel := c.bounded(ctx)
	defer queryCancel()
	rows, err := tx.QueryContext(queryCtx, query, args...)
	if err != nil {
		return TableData{}, mapSelectDeniedMySQL(err, realTable, len(filterValues) > 0)
	}
	defer rows.Close()

	out, err := scanLabeledRows(rows, columnNames)
	if err != nil {
		return TableData{}, mapSelectDeniedMySQL(err, realTable, len(filterValues) > 0)
	}

	var totalApprox sql.NullInt64
	err = tx.QueryRowContext(queryCtx, timedSelect(variant, c.timeoutSec,
		`cast(table_rows as signed) from information_schema.tables
		 where table_schema = ? and table_name = ?`), realSchema, realTable).Scan(&totalApprox)
	if err != nil {
		return TableData{}, err
	}
	total := int64(-1)
	if totalApprox.Valid {
		total = totalApprox.Int64
	}

	if err := tx.Commit(); err != nil {
		return TableData{}, err
	}
	return TableData{Columns: columns, Rows: out, TotalApprox: total}, nil
}

func (c *MySQLSource) CommonValues(ctx context.Context, schema *string, table, column string) ([]CommonValueEntry, error) {
	variant, err := c.variantOf(ctx)
	if err != nil {
		return nil, err
	}
	tx, err := c.pinnedTx(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	realSchema, err := c.resolveSchemaInTx(ctx, tx, variant, schema)
	if err != nil {
		return nil, err
	}
	tables, err := c.allowedTablesInTx(ctx, tx, variant, realSchema)
	if err != nil {
		return nil, err
	}
	realTable, err := requireExact(tables, table, NotAllowedTable)
	if err != nil {
		return nil, err
	}
	columns, err := c.allowedColumnsInTx(ctx, tx, variant, realSchema, realTable)
	if err != nil {
		return nil, err
	}
	if _, err := requireExact(columns, column, NotAllowedColumn); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	// MySQL has no portable common-value statistics (`spec/protocol.md` §5.5).
	return []CommonValueEntry{}, nil
}

// mysqlForeignKeyRow is one column pair of a foreign key, each end with the
// database it is in.
type mysqlForeignKeyRow struct {
	fromSchema, fromTable, constraint, toSchema, toTable string
	pair                                                 ColumnPair
}

// mysqlListedTables is the tables information_schema.tables shows, by database
// and name.
//
// With lower_case_table_names = 2 (macOS) names ignore case, and InnoDB can
// give a key's tables in lower case, so there they are looked up by
// lower-cased name.
type mysqlListedTables struct {
	foldsCase bool
	byName    map[[2]string][2]string
}

func (l *mysqlListedTables) key(schema, table string) [2]string {
	if l.foldsCase {
		return [2]string{strings.ToLower(schema), strings.ToLower(table)}
	}
	return [2]string{schema, table}
}

func (l *mysqlListedTables) add(schema, table string) {
	l.byName[l.key(schema, table)] = [2]string{schema, table}
}

// respell gives a key's table its listed spelling; false when it isn't listed.
func (l *mysqlListedTables) respell(schema, table *string) bool {
	listed, ok := l.byName[l.key(*schema, *table)]
	if ok {
		*schema, *table = listed[0], listed[1]
	}
	return ok
}

// listedTablesAmong reads the tables, not views, of the databases the keys name.
func (c *MySQLSource) listedTablesAmong(ctx context.Context, tx queryer, variant mysqlVariant, keys []mysqlForeignKeyRow) (*mysqlListedTables, error) {
	seen := map[string]bool{}
	var schemas []any
	for _, k := range keys {
		for _, schema := range []string{k.fromSchema, k.toSchema} {
			if !seen[schema] {
				seen[schema] = true
				schemas = append(schemas, schema)
			}
		}
	}
	rows, err := tx.QueryContext(ctx, timedSelect(variant, c.timeoutSec,
		`table_schema, table_name, @@lower_case_table_names = 2 from information_schema.tables
		 where table_schema in (?`+strings.Repeat(", ?", len(schemas)-1)+`)
		   and `+mysqlListedTableTypeSQL+` and table_type <> 'VIEW'`), schemas...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	listed := &mysqlListedTables{byName: map[[2]string][2]string{}}
	for rows.Next() {
		var schema, table string
		if err := rows.Scan(&schema, &table, &listed.foldsCase); err != nil {
			return nil, err
		}
		listed.add(schema, table)
	}
	return listed, rows.Err()
}

// foreignKeyRowsInTx lists each foreign key with an end in schema, or only
// those to target in it. The other end may be in any database.
//
// key_column_usage names a referenced table even to a role with no privilege
// on it, so both ends must also be in information_schema.tables, which hides
// such a table.
func (c *MySQLSource) foreignKeyRowsInTx(ctx context.Context, tx queryer, variant mysqlVariant, schema string, target *string) ([]mysqlForeignKeyRow, error) {
	ctx, cancel := c.bounded(ctx)
	defer cancel()

	// Not referential_constraints, whose referenced-name column MariaDB nulls
	// for a role lacking privilege on the referenced table.
	filter, args := `kcu.referenced_table_schema is not null
		   and (kcu.referenced_table_schema = ? or kcu.table_schema = ?)`, []any{schema, schema}
	if target != nil {
		filter, args = `kcu.referenced_table_schema = ? and kcu.referenced_table_name = ?`, []any{schema, *target}
	}
	rows, err := tx.QueryContext(ctx, timedSelect(variant, c.timeoutSec,
		`kcu.table_schema, kcu.table_name, kcu.constraint_name,
		        kcu.referenced_table_schema, kcu.referenced_table_name,
		        kcu.column_name, kcu.referenced_column_name
		 from information_schema.key_column_usage kcu
		 where `+filter+`
		 order by cast(kcu.table_schema as binary), cast(kcu.table_name as binary),
		          kcu.constraint_name, kcu.ordinal_position`), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var keys []mysqlForeignKeyRow
	for rows.Next() {
		var k mysqlForeignKeyRow
		if err := rows.Scan(&k.fromSchema, &k.fromTable, &k.constraint, &k.toSchema, &k.toTable, &k.pair.From, &k.pair.To); err != nil {
			return nil, err
		}
		keys = append(keys, k)
	}
	if err := rows.Err(); err != nil || len(keys) == 0 {
		return nil, err
	}

	// Views stay out: a key made with foreign_key_checks off can name one, or
	// a table that doesn't exist.
	listed, err := c.listedTablesAmong(ctx, tx, variant, keys)
	if err != nil {
		return nil, err
	}
	visible := keys[:0]
	for _, k := range keys {
		if !listed.respell(&k.fromSchema, &k.fromTable) || !listed.respell(&k.toSchema, &k.toTable) {
			continue
		}
		// Compared again here: the catalog's collation can fold case, and App
		// and app can be two databases.
		inScope := k.fromSchema == schema || k.toSchema == schema
		if target != nil {
			inScope = k.toSchema == schema && k.toTable == *target
		}
		if inScope {
			visible = append(visible, k)
		}
	}
	return visible, nil
}

// ReferencedBy serves GET /api/tables/referenced-by (spec/protocol.md §5.9).
func (c *MySQLSource) ReferencedBy(ctx context.Context, schema *string, table string) ([]ReferencedByEntry, error) {
	variant, err := c.variantOf(ctx)
	if err != nil {
		return nil, err
	}
	tx, err := c.pinnedTx(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	realSchema, err := c.resolveSchemaInTx(ctx, tx, variant, schema)
	if err != nil {
		return nil, err
	}
	allowed, err := c.allowedTablesInTx(ctx, tx, variant, realSchema)
	if err != nil {
		return nil, err
	}
	if _, err := requireExact(allowed, table, NotAllowedTable); err != nil {
		return nil, err
	}
	keys, err := c.foreignKeyRowsInTx(ctx, tx, variant, realSchema, &table)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}

	mapped := make([]ReferencedByEntry, len(keys))
	for i, k := range keys {
		mapped[i] = ReferencedByEntry{
			Table:      k.fromTable,
			Schema:     otherSchema(k.fromSchema, realSchema),
			Constraint: k.constraint,
			Columns:    []ColumnPair{k.pair},
		}
	}
	return groupReferencedBy(mapped), nil
}

// ForeignKeys serves GET /api/foreign-keys (spec/protocol.md §5.14).
func (c *MySQLSource) ForeignKeys(ctx context.Context, schema *string) ([]ForeignKey, error) {
	variant, err := c.variantOf(ctx)
	if err != nil {
		return nil, err
	}
	tx, err := c.pinnedTx(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	realSchema, err := c.resolveSchemaInTx(ctx, tx, variant, schema)
	if err != nil {
		return nil, err
	}
	keys, err := c.foreignKeyRowsInTx(ctx, tx, variant, realSchema, nil)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}

	mapped := make([]ForeignKey, len(keys))
	for i, k := range keys {
		mapped[i] = ForeignKey{
			Table:      k.fromTable,
			Schema:     otherSchema(k.fromSchema, realSchema),
			Constraint: k.constraint,
			References: ForeignKeyTarget{Table: k.toTable, Schema: otherSchema(k.toSchema, realSchema)},
			Columns:    []ColumnPair{k.pair},
		}
	}
	return groupForeignKeys(mapped), nil
}

// Structure serves GET /api/tables/structure (spec/protocol.md §5.10).
func (c *MySQLSource) Structure(ctx context.Context, schema *string, table string) (Structure, error) {
	variant, err := c.variantOf(ctx)
	if err != nil {
		return Structure{}, err
	}
	tx, err := c.pinnedTx(ctx)
	if err != nil {
		return Structure{}, err
	}
	defer tx.Rollback()

	realSchema, err := c.resolveSchemaInTx(ctx, tx, variant, schema)
	if err != nil {
		return Structure{}, err
	}
	allowed, err := c.allowedTablesInTx(ctx, tx, variant, realSchema)
	if err != nil {
		return Structure{}, err
	}
	if _, err := requireExact(allowed, table, NotAllowedTable); err != nil {
		return Structure{}, err
	}

	qctx, cancel := c.bounded(ctx)
	defer cancel()
	out := newStructure()

	// MariaDB's statistics view has no expression column; MySQL
	// reports a functional key part there with a NULL column_name.
	keyPart := "coalesce(s.column_name, s.expression)"
	if variant == variantMariaDB {
		keyPart = "s.column_name"
	}
	rows, err := tx.QueryContext(qctx, timedSelect(variant, c.timeoutSec,
		`s.index_name, cast(s.non_unique as signed), s.index_type, `+keyPart+`
		 from information_schema.statistics s
		 where s.table_schema = ? and s.table_name = ?
		 order by s.index_name, s.seq_in_index`), realSchema, table)
	if err != nil {
		return Structure{}, err
	}
	for rows.Next() {
		var name, method string
		var nonUnique int64
		var column sql.NullString
		if err := rows.Scan(&name, &nonUnique, &method, &column); err != nil {
			rows.Close()
			return Structure{}, err
		}
		out.Indexes = append(out.Indexes, IndexInfo{
			Name: name, Columns: []string{column.String}, Unique: nonUnique == 0,
			Method: strings.ToLower(method),
		})
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return Structure{}, err
	}
	out.Indexes = mergeRuns(out.Indexes, sameIndex, mergeIndex)

	// MariaDB adds a system-versioned table's hidden row_end to its primary
	// and unique keys; only listed columns are reported.
	rows, err = tx.QueryContext(qctx, timedSelect(variant, c.timeoutSec,
		`tc.constraint_type, tc.constraint_name, kcu.column_name
		 from information_schema.table_constraints tc
		 join information_schema.key_column_usage kcu
		   on kcu.constraint_schema = tc.constraint_schema
		  and kcu.constraint_name = tc.constraint_name
		  and kcu.table_schema = tc.table_schema
		  and kcu.table_name = tc.table_name
		 where tc.table_schema = ? and tc.table_name = ?
		   and tc.constraint_type in ('PRIMARY KEY', 'UNIQUE')
		   and exists (select 1 from information_schema.columns c
		     where c.table_schema = kcu.table_schema and c.table_name = kcu.table_name
		       and c.column_name = kcu.column_name)
		 order by tc.constraint_type desc, tc.constraint_name, kcu.ordinal_position`),
		realSchema, table)
	if err != nil {
		return Structure{}, err
	}
	for rows.Next() {
		var kind, name, column string
		if err := rows.Scan(&kind, &name, &column); err != nil {
			rows.Close()
			return Structure{}, err
		}
		if kind == "PRIMARY KEY" {
			if out.Constraints.PrimaryKey == nil {
				out.Constraints.PrimaryKey = &ConstraintPK{Name: name}
			}
			out.Constraints.PrimaryKey.Columns = append(out.Constraints.PrimaryKey.Columns, column)
			continue
		}
		out.Constraints.Unique = append(out.Constraints.Unique, ConstraintUnique{Name: name, Columns: []string{column}})
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return Structure{}, err
	}
	out.Constraints.Unique = mergeRuns(out.Constraints.Unique, sameUnique, mergeUnique)

	// Read key_column_usage for the referenced table, not
	// referential_constraints, which MariaDB nulls for a role lacking
	// privilege on it (same reason as ReferencedBy).
	rows, err = tx.QueryContext(qctx, timedSelect(variant, c.timeoutSec,
		`kcu.constraint_name, kcu.referenced_table_schema, kcu.referenced_table_name,
		        kcu.column_name, kcu.referenced_column_name, rc.delete_rule, rc.update_rule
		 from information_schema.key_column_usage kcu
		 join information_schema.referential_constraints rc
		   on rc.constraint_schema = kcu.constraint_schema
		  and rc.constraint_name = kcu.constraint_name
		  and rc.table_name = kcu.table_name
		 where kcu.table_schema = ? and kcu.table_name = ?
		   and kcu.referenced_table_name is not null
		 order by kcu.constraint_name, kcu.ordinal_position`), realSchema, table)
	if err != nil {
		return Structure{}, err
	}
	for rows.Next() {
		var name, refSchema, refTable, from, to, del, upd string
		if err := rows.Scan(&name, &refSchema, &refTable, &from, &to, &del, &upd); err != nil {
			rows.Close()
			return Structure{}, err
		}
		fk := ConstraintFK{
			Name: name, Table: refTable,
			Columns:  []ColumnPair{{From: from, To: to}},
			OnDelete: strings.ToUpper(del), OnUpdate: strings.ToUpper(upd),
		}
		if refSchema != realSchema {
			fk.Schema = refSchema
		}
		out.Constraints.ForeignKeys = append(out.Constraints.ForeignKeys, fk)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return Structure{}, err
	}
	out.Constraints.ForeignKeys = mergeRuns(out.Constraints.ForeignKeys, sameFK, mergeFK)

	// MariaDB names unnamed table-level checks per table, so its view
	// carries table_name for the join; MySQL's has none.
	ccTable := ""
	if variant == variantMariaDB {
		ccTable = "and cc.table_name = tc.table_name "
	}
	rows, err = tx.QueryContext(qctx, timedSelect(variant, c.timeoutSec,
		`tc.constraint_name, cc.check_clause
			 from information_schema.table_constraints tc
			 join information_schema.check_constraints cc
			   on cc.constraint_schema = tc.constraint_schema
			  and cc.constraint_name = tc.constraint_name `+ccTable+`
			 where tc.table_schema = ? and tc.table_name = ?
			   and tc.constraint_type = 'CHECK'
			 order by tc.constraint_name`), realSchema, table)
	if err != nil {
		return Structure{}, err
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		var clause sql.NullString
		if err := rows.Scan(&name, &clause); err != nil {
			return Structure{}, err
		}
		out.Constraints.Check = append(out.Constraints.Check, ConstraintCheck{Name: name, Expression: clause.String})
	}
	if err := rows.Err(); err != nil {
		return Structure{}, err
	}
	rows.Close()
	if err := tx.Commit(); err != nil {
		return Structure{}, err
	}
	return out, nil
}
