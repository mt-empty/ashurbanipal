//go:build mysql

package ashurbanipal

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"regexp"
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
	registerDatabaseMessage(func(err error) (string, bool) {
		var myErr *mysql.MySQLError
		if !errors.As(err, &myErr) {
			return "", false
		}
		return myErr.Message, true
	})
}

var mysqlJoinDialect = joinDialect{
	quote:             quoteIdentMySQL,
	render:            mysqlRender,
	value:             mysqlValue,
	numbered:          false,
	reportsCollations: true,
	ilike:             ilikeLoweredLike,
	page:              pageKeyFirst,
	jsonText:          mysqlJSONText,
	jsonValue:         mysqlJSONValue,
	jsonLiteral:       mysqlJSONLiteral,
	// MySQL doesn't treat `group is null` as grouped when group is an
	// expression, as for a vector (error 1055), so the groups are
	// ordered and cut one level out, by g0.k.
	// Ties sort by g0.o, a prefix of the group, where the column sortsByPrefix.
	valueCounts: func(group, sortTie, value, fromWhere string) string {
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

func mysqlDialect(variant mysqlVariant) joinDialect {
	d := mysqlJoinDialect
	if variant == variantMariaDB {
		d.jsonLiteral = mariadbJSONLiteral
	}
	return d
}

var (
	// mysqlDateDigits is the digits MySQL reads as a day beside a date column,
	// with or without a time (20160101), when they are text. As an integer they
	// are that number, so every DATETIME would be after them.
	mysqlDateDigits = regexp.MustCompile(`^([0-9]{6}|[0-9]{8}|[0-9]{12}|[0-9]{14})$`)
	// mysqlBitDigits is the digits the grid shows for a BIT column.
	mysqlBitDigits = regexp.MustCompile(`^[01]{1,64}$`)
)

// mysqlValue binds a value for a comparison with col itself.
func mysqlValue(col colMeta, v FilterLiteral, bind func(any) string) string {
	number := v.Kind == LiteralNumber
	switch {
	case number && col.cast == "FLOAT":
		return "CAST(" + bind(v.Text) + " AS FLOAT)"
	case number && col.class == classTemporal && mysqlDateDigits.MatchString(v.Text):
		return bind(v.Text)
	case number:
		return mysqlNumber(v.Text, bind)
	case col.cast == "JSON":
		// Without the cast, MySQL reads {} as a JSON string, which never equals a document.
		return "CAST(" + bind(v.Text) + " AS JSON)"
	case v.Kind == LiteralBool:
		return mysqlBool(v, bind)
	case col.render == renderHex:
		if b, ok := hexBytes(v.Text); ok {
			return bind(b)
		}
	case col.render < 0 && mysqlBitDigits.MatchString(v.Text): // renderMySQLBits
		return "CAST(CONV(" + bind(v.Text) + ", 2, 10) AS UNSIGNED)"
	}
	return bind(v.Text)
}

// mysqlNumber binds a number as MySQL reads it unquoted: an integer, an exact
// decimal with the digits typed, or a double where it has an exponent or no
// decimal holds it.
func mysqlNumber(n string, bind func(any) string) string {
	const maxDigits, maxFraction = 65, 30
	if whole, err := strconv.ParseInt(n, 10, 64); err == nil {
		return "CAST(" + bind(whole) + " AS SIGNED)"
	}
	p := bind(n)
	whole, fraction, _ := strings.Cut(strings.TrimLeft(n, "+-"), ".")
	if strings.ContainsAny(n, "eE") || len(fraction) > maxFraction || len(whole)+len(fraction) > maxDigits {
		return "CAST(" + p + " AS DOUBLE)"
	}
	return fmt.Sprintf("CAST(%s AS DECIMAL(%d,%d))", p, maxDigits, len(fraction))
}

// mysqlBool is 1 or 0, as in SQL.
func mysqlBool(v FilterLiteral, bind func(any) string) string {
	n := int64(0)
	if v.Text == "true" {
		n = 1
	}
	return "CAST(" + bind(n) + " AS SIGNED)"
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

// mysqlJSONText is left uncast, so the utf8mb4_bin text compares
// case-sensitively.
func mysqlJSONText(expr string, path []PathStep, bind func(any) string) string {
	guard, value := mysqlJSONGuarded(expr, path, bind)
	return guard + " JSON_UNQUOTE(" + value + ") END"
}

// mysqlJSONValue keeps the whole comparison inside the CASE: MariaDB reads a
// JSON true as 1 only straight from JSON_EXTRACT.
func mysqlJSONValue(expr string, path []PathStep, bind func(any) string) (before, after string) {
	guard, value := mysqlJSONGuarded(expr, path, bind)
	return guard + " " + value, " END"
}

// mysqlJSONGuarded is the CASE that maps a JSON null to NULL, up to its ELSE,
// and the value that follows it. Only JSON_EXTRACT takes a bound path; CONVERT
// is for MariaDB's collation check.
func mysqlJSONGuarded(expr string, path []PathStep, bind func(any) string) (guard, value string) {
	p := jsonPathString(path)
	guard = "CASE WHEN JSON_TYPE(JSON_EXTRACT(" + expr + ", " + bind(p) + ")) = CONVERT('NULL' USING utf8mb4) THEN NULL ELSE"
	return guard, "JSON_EXTRACT(" + expr + ", " + bind(p) + ")"
}

// mysqlJSONLiteral: MySQL has a JSON boolean, which equals no number.
func mysqlJSONLiteral(v FilterLiteral, bind func(any) string) string {
	if v.Kind == LiteralBool {
		return "CAST(" + bind(v.Text) + " AS JSON)"
	}
	return mysqlNumber(v.Text, bind)
}

// mariadbJSONLiteral: MariaDB has no JSON boolean, so true is 1.
func mariadbJSONLiteral(v FilterLiteral, bind func(any) string) string {
	if v.Kind == LiteralBool {
		return mysqlBool(v, bind)
	}
	return mysqlNumber(v.Text, bind)
}

// mysqlColMeta is a column with everything its type decides.
func mysqlColMeta(name, dataType, columnType string, variant mysqlVariant) colMeta {
	class := mysqlColumnClass(dataType)
	col := colMeta{
		name: name, typeName: columnType, class: class,
		render:        mysqlColumnRender(dataType, columnType, variant),
		sortsByPrefix: mysqlSortsByPrefix(dataType),
		// Stored as characters, so MySQL's own LIKE reads what the grid shows.
		nativeLike: class == classText || class == classEnum || class == classJSON || strings.EqualFold(dataType, "set"),
		// MySQL finds no row for a TIME in a list of bound values, cast or not.
		splitsLists: class == classTime && variant == variantMySQL,
		// MySQL reads a bound value that is no date as NULL, so a NOT of the list finds no row.
		castsLists: class == classTemporal && variant == variantMySQL,
	}
	switch col.render {
	case renderWKT, renderMariaDBVector, renderMySQLVector:
		col.comparison = compareTextEquality
	}
	if cast := strings.ToUpper(dataType); cast == "FLOAT" || cast == "JSON" {
		col.cast = cast
	}
	return col
}

// mysqlColumnClass maps information_schema types to spec/protocol.md
// §5.4.1 classes (docs/adapter-decisions/mysql-mariadb.md §5.11).
func mysqlColumnClass(dataType string) columnClass {
	switch strings.ToLower(dataType) {
	case "tinyint", "smallint", "mediumint", "int", "integer", "bigint", "decimal", "numeric":
		return classNumber
	case "float", "double":
		return classFloat
	case "date", "datetime", "timestamp":
		return classTemporal
	case "time":
		return classTime
	case "char", "varchar", "tinytext", "text", "mediumtext", "longtext":
		return classText
	case "binary", "varbinary", "tinyblob", "blob", "mediumblob", "longblob":
		return classBinary
	case "uuid":
		return classUUID
	case "enum":
		return classEnum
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
		return 0, &connectionError{err}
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
	tx, err := c.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, &connectionError{err}
	}
	return tx, nil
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

// refusal is the database's refusal of a table with no readable column: every
// table has a column, so the role lacks the right to any, or it is a view whose
// definition no longer resolves.
func (c *MySQLSource) refusal(ctx context.Context, tx queryer, variant mysqlVariant, schema, table string) error {
	ctx, cancel := c.bounded(ctx)
	defer cancel()
	var one int
	err := tx.QueryRowContext(ctx, timedSelect(variant, c.timeoutSec,
		"1 from "+quoteIdentMySQL(schema)+"."+quoteIdentMySQL(table)+" limit 1")).Scan(&one)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return mysqlQueryError(err, false)
	}
	return &NotReadableError{Message: fmt.Sprintf("table %q lists no columns", table)}
}

func (c *MySQLSource) allowedColumnsInTx(ctx context.Context, tx queryer, variant mysqlVariant, schema, table string) ([]string, error) {
	columns, err := c.selectStrings(ctx, tx, variant,
		`column_name from information_schema.columns
		 where table_schema = ? and table_name = ?
		   and find_in_set('select', privileges)
		 order by ordinal_position`, schema, table)
	if err == nil && len(columns) == 0 {
		return nil, c.refusal(ctx, tx, variant, schema, table)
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
		   and find_in_set('select', privileges)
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
		col := mysqlColMeta(name, dataType, columnType, variant)
		col.comment = comment
		if jsonColumns[name] {
			col.typeName, col.class = "json", classJSON
		}
		if collation.Valid {
			col.collation = &collation.String
		}
		meta.columns = append(meta.columns, col)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return tableMeta{}, err
	}
	rows.Close()
	if len(meta.columns) == 0 {
		return tableMeta{}, c.refusal(ctx, tx, variant, schema, table)
	}

	pk, fk, err := c.keyMetadataInTx(ctx, tx, variant, schema, table)
	if err != nil {
		return tableMeta{}, err
	}
	keys, err := c.uniqueKeys(metaCtx, tx, variant, schema, table)
	if err != nil {
		return tableMeta{}, err
	}
	// From the index list: key_column_usage hides a key column the role can't
	// read.
	if primaryKeyIsPartial(meta.columns, keys) {
		pk = nil
	}
	for i := range meta.columns {
		col := &meta.columns[i]
		col.key, col.references = joinKeyOf(col.name, pk, fk)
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
func (c *MySQLSource) CountTable(ctx context.Context, schema *string, table string, filter []Condition) (RowCount, error) {
	variant, err := c.variantOf(ctx)
	if err != nil {
		return RowCount{}, err
	}
	tx, err := c.pinnedTx(ctx)
	if err != nil {
		return RowCount{}, err
	}
	defer tx.Rollback()
	realSchema, err := c.resolveSchemaInTx(ctx, tx, variant, schema)
	if err != nil {
		return RowCount{}, err
	}
	tables, err := c.allowedTablesInTx(ctx, tx, variant, realSchema)
	if err != nil {
		return RowCount{}, err
	}
	realTable, err := requireExact(tables, table, NotAllowedTable)
	if err != nil {
		return RowCount{}, err
	}
	meta, err := c.tableMeta(ctx, tx, variant, realSchema, realTable)
	if err != nil {
		return RowCount{}, err
	}
	whereClause, values, err := tableWhereClause(filter, meta, mysqlDialect(variant), countFirstParam)
	if err != nil {
		return RowCount{}, err
	}
	// Identifiers are catalog-validated as in QueryTable; every value is a
	// bound ? parameter.
	body := fmt.Sprintf("count(*) from %s.%s%s", quoteIdentMySQL(realSchema), quoteIdentMySQL(realTable), whereClause)
	return c.scanCount(ctx, tx, timedSelect(variant, c.timeoutSec, body), values, len(filter) > 0)
}

// CountJoin serves GET /api/tables/join/count (spec/protocol.md §5.12.2).
func (c *MySQLSource) CountJoin(ctx context.Context, schema *string, spec JoinSpec, filter []Condition) (RowCount, error) {
	variant, err := c.variantOf(ctx)
	if err != nil {
		return RowCount{}, err
	}
	tx, err := c.pinnedTx(ctx)
	if err != nil {
		return RowCount{}, err
	}
	defer tx.Rollback()
	plan, _, err := c.planJoinInTx(ctx, tx, variant, schema, spec, JoinOpts{Filter: filter})
	if err != nil {
		return RowCount{}, err
	}
	// Built from catalog names and generated aliases only.
	body, values := buildJoinCount(plan, mysqlDialect(variant))
	return c.scanCount(ctx, tx, timedSelect(variant, c.timeoutSec, body), values, plan.compares())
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
	body, values, err := buildTableValueCounts(meta, from, column, filter, mysqlDialect(variant))
	if err != nil {
		return ValueCounts{}, err
	}
	return c.scanValueCounts(ctx, tx, timedSelect(variant, c.timeoutSec, body), values, len(filter) > 0)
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
	body, values, err := buildJoinValueCounts(plan, mysqlDialect(variant), columnJoin, column)
	if err != nil {
		return ValueCounts{}, err
	}
	return c.scanValueCounts(ctx, tx, timedSelect(variant, c.timeoutSec, body), values, plan.compares())
}

// scanValueCounts runs a value-counts statement. Its warnings are not reported:
// ordering the groups raises some that the request did not cause.
func (c *MySQLSource) scanValueCounts(ctx context.Context, tx *sql.Tx, query string, values []any, compares bool) (ValueCounts, error) {
	queryCtx, cancel := c.bounded(ctx)
	defer cancel()
	rows, err := tx.QueryContext(queryCtx, query, values...)
	if err != nil {
		return ValueCounts{}, mysqlQueryError(err, compares)
	}
	defer rows.Close()
	out, err := scanValueCounts(rows)
	if err != nil {
		return ValueCounts{}, mysqlQueryError(err, compares)
	}
	rows.Close()
	if err := tx.Commit(); err != nil {
		return ValueCounts{}, err
	}
	return out, nil
}

func (c *MySQLSource) scanCount(ctx context.Context, tx *sql.Tx, query string, values []any, compares bool) (RowCount, error) {
	queryCtx, cancel := c.bounded(ctx)
	defer cancel()
	var n RowCount
	if err := tx.QueryRowContext(queryCtx, query, values...).Scan(&n.Count); err != nil {
		return RowCount{}, mysqlQueryError(err, compares)
	}
	var err error
	if n.Warnings, err = mysqlWarnings(queryCtx, tx, compares); err != nil {
		return RowCount{}, err
	}
	if err := tx.Commit(); err != nil {
		return RowCount{}, err
	}
	return n, nil
}

// mysqlWarnings is what the last statement on tx warned about, asked only when
// it held a comparison from the request. It must run before any other statement,
// which would clear the list (docs/adapter-decisions/mysql-mariadb.md §5.4.2).
func mysqlWarnings(ctx context.Context, tx *sql.Tx, compares bool) (*Warnings, error) {
	if !compares {
		return nil, nil
	}
	var w Warnings
	if err := tx.QueryRowContext(ctx, "show count(*) warnings").Scan(&w.Count); err != nil || w.Count == 0 {
		return nil, err
	}
	var level, code string
	err := tx.QueryRowContext(ctx, "show warnings limit 1").Scan(&level, &code, &w.First)
	// No row where max_error_count is 0, which keeps no messages.
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	return &w, nil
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
	body, values := buildJoinSelect(plan, mysqlDialect(variant))
	args := make([]interface{}, 0, len(values)+2)
	for _, v := range values {
		args = append(args, v)
	}
	args = append(args, opts.Limit+1, opts.Offset)
	queryCtx, queryCancel := c.bounded(ctx)
	defer queryCancel()
	rows, err := tx.QueryContext(queryCtx, timedSelect(variant, c.timeoutSec, body), args...)
	if err != nil {
		return JoinData{}, mysqlQueryError(err, plan.compares())
	}
	defer rows.Close()
	out, hasMore, err := scanJoinPage(rows, plan.labels, opts.Limit)
	if err != nil {
		return JoinData{}, mysqlQueryError(err, plan.compares())
	}
	rows.Close()
	warnings, err := mysqlWarnings(queryCtx, tx, plan.compares())
	if err != nil {
		return JoinData{}, err
	}
	if err := tx.Commit(); err != nil {
		return JoinData{}, err
	}
	return JoinData{Columns: plan.columnInfos(realSchema), Rows: out, HasMore: hasMore, Warnings: warnings}, nil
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

// mysqlQueryError is queryError, with a refused read as not_readable
// (spec/protocol.md §2): a table (1142) or a column
// (1143) the role can't read, and a view that no longer resolves (1356) or whose
// definer is gone (1449, reported as 1045 to a role without SET_USER_ID).
func mysqlQueryError(err error, compares bool) error {
	var number uint16
	var myErr *mysql.MySQLError
	if errors.As(err, &myErr) {
		number = myErr.Number
	}
	switch number {
	case 1045, 1142, 1143, 1356, 1449:
		return notReadable(err)
	}
	return queryError(err, compares, mysqlServerTrouble(number))
}

// mysqlServerTrouble: a file, memory or storage error (every code under 1000 is
// one), a shutdown, a full temporary table, a lock timeout, a deadlock, or a
// killed query.
func mysqlServerTrouble(number uint16) bool {
	switch number {
	case 1021, 1024, 1026, 1030, 1034, 1037, 1038, 1041, 1053, 1114, 1205, 1213, 1317:
		return true
	}
	return number < 1000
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
	body, filterValues := buildJoinSelect(plan, mysqlDialect(variant))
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
		return TableData{}, mysqlQueryError(err, plan.compares())
	}
	defer rows.Close()

	out, err := scanLabeledRows(rows, columnNames)
	if err != nil {
		return TableData{}, mysqlQueryError(err, plan.compares())
	}
	warnings, err := mysqlWarnings(queryCtx, tx, plan.compares())
	if err != nil {
		return TableData{}, err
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
	return TableData{Columns: columns, Rows: out, TotalApprox: total, Warnings: warnings}, nil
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
