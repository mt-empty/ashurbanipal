package ashurbanipal

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"reflect"
	"strconv"
	"strings"
	"time"
)

// PostgresSource implements the Postgres backend (`spec/protocol.md` §5).
type PostgresSource struct {
	db      *sql.DB
	timeout time.Duration
}

// NewPostgresSource browses the database db connects to, with that role's
// privileges. Every query is bounded by queryTimeoutSecs (`spec/protocol.md`
// §6); below 1 means the default.
func NewPostgresSource(db *sql.DB, queryTimeoutSecs int) *PostgresSource {
	return &PostgresSource{db: db, timeout: time.Duration(effectiveQueryTimeoutSecs(queryTimeoutSecs)) * time.Second}
}

var _ DbSource = (*PostgresSource)(nil)

// pgError matches a driver error by method, not by pgx's type, so the
// library compiles in no Postgres driver; pgx's *pgconn.PgError satisfies it.
type pgError interface {
	error
	SQLState() string
}

func asPgError(err error) (pgError, bool) {
	var pgErr pgError
	return pgErr, errors.As(err, &pgErr)
}

// pgErrorMessage is the primary message alone. pgx formats Error() as
// "SEVERITY: message (SQLSTATE code)", and the severity may be localized.
func pgErrorMessage(pgErr pgError) string {
	text := pgErr.Error()
	msg, ok := strings.CutSuffix(text, " (SQLSTATE "+pgErr.SQLState()+")")
	if !ok {
		return text
	}
	if _, rest, found := strings.Cut(msg, ": "); found {
		return rest
	}
	return msg
}

// pgErrorField is a field of the driver's error as text, or "" where the driver
// has none. Drivers give some parts of an error only as a field.
func pgErrorField(pgErr pgError, name string) string {
	v := reflect.Indirect(reflect.ValueOf(pgErr))
	if v.Kind() != reflect.Struct || !v.FieldByName(name).IsValid() {
		return ""
	}
	return fmt.Sprint(v.FieldByName(name))
}

// pgErrorPosition is where in the statement the error is, 1-based and in
// characters, or 0: a number in pgx, a string in lib/pq.
func pgErrorPosition(pgErr pgError) int {
	at, _ := strconv.Atoi(pgErrorField(pgErr, "Position"))
	return at
}

func init() {
	registerTimeoutDetector(func(err error) bool {
		pgErr, ok := asPgError(err)
		return ok && pgErr.SQLState() == "57014"
	})
	registerDatabaseMessage(func(err error) (string, bool) {
		pgErr, ok := asPgError(err)
		if !ok {
			return "", false
		}
		return pgErrorMessage(pgErr), true
	})
}

var pgJoinDialect = joinDialect{
	quote:             quoteIdent,
	render:            func(c string, _ cellRender) string { return c + "::text" },
	value:             pgValue,
	numbered:          true,
	reportsCollations: true,
	ilike:             ilikeNative,
	jsonText:          pgJSONText,
	jsonValue:         pgJSONValue,
	jsonLiteral:       pgJSONLiteral,
	page:              pageRenderAfterLimit,
	// collate "C" makes a text tie byte order, whatever the column's collation.
	valueCounts: func(group, textTie, value, fromWhere string) string {
		tie := group
		if textTie != "" {
			tie = textTie + ` collate "C"`
		}
		return fmt.Sprintf(`%[3]s as v, n, group_count, total from (select %[1]s as k, %[2]s as t, `+
			`count(*) as n, count(*) over () as group_count, (sum(count(*)) over ())::int8 as total `+
			`%[4]s group by %[1]s order by count(*) desc, %[2]s nulls last limit %[5]d) g `+
			`order by n desc, t nulls last`,
			group, tie, value, fromWhere, valueCountsLimit)
	},
}

// pgValue casts a value to the column's own type, and a number in an integer or
// numeric column to whatever holds it exactly, so int_col > 1.5 runs and int8
// still serves the column's index.
func pgValue(col colMeta, v FilterLiteral, bind func(any) string) string {
	p := bind(v.Text)
	if v.Kind != LiteralNumber || col.class != classNumber {
		return p + "::" + col.cast
	}
	if _, err := strconv.ParseInt(v.Text, 10, 64); err != nil {
		return p + "::numeric"
	}
	return p + "::int8"
}

// pgJSONText is (col -> $3::text -> $4::int ->> $5::text): one bind per
// step; the cast picks the key or index form of the operator, on json and
// jsonb alike.
func pgJSONText(expr string, path []PathStep, bind func(any) string) string {
	return pgJSONArrows(expr, path, "->>", bind)
}

// pgJSONValue ends the same path in ->, read as jsonb whatever the column's
// type, since json has no comparison. Only the value found is converted.
func pgJSONValue(expr string, path []PathStep, bind func(any) string) (before, after string) {
	return "nullif(" + pgJSONArrows(expr, path, "->", bind) + "::jsonb, 'null'::jsonb)", ""
}

func pgJSONArrows(expr string, path []PathStep, last string, bind func(any) string) string {
	var b strings.Builder
	b.WriteString("(" + expr)
	for i, s := range path {
		arrow := "->"
		if i == len(path)-1 {
			arrow = last
		}
		if s.IsIndex {
			b.WriteString(" " + arrow + " " + bind(strconv.Itoa(s.Index)) + "::int")
		} else {
			b.WriteString(" " + arrow + " " + bind(s.Key) + "::text")
		}
	}
	b.WriteString(")")
	return b.String()
}

// pgJSONLiteral is a subselect, so Postgres converts the value once: to_jsonb
// is only stable, and it would run for every row.
func pgJSONLiteral(v FilterLiteral, bind func(any) string) string {
	target := "numeric"
	if v.Kind == LiteralBool {
		target = "boolean"
	}
	return "(select to_jsonb(" + bind(v.Text) + "::" + target + "))"
}

// pgColumnClass maps information_schema types to spec/protocol.md §5.4.1
// classes (docs/adapter-decisions/postgres.md §5.11).
func pgColumnClass(dataType, udtName string, isEnum bool) columnClass {
	switch dataType {
	case "smallint", "integer", "bigint", "numeric":
		return classNumber
	case "real", "double precision":
		return classFloat
	case "date", "timestamp without time zone", "timestamp with time zone":
		return classTemporal
	case "time without time zone", "time with time zone":
		return classTime
	case "character varying", "character", "text":
		return classText
	case "uuid":
		return classUUID
	case "boolean":
		return classBoolean
	case "bytea":
		return classBinary
	case "json", "jsonb":
		return classJSON
	case "ARRAY":
		return classArray
	case "USER-DEFINED":
		switch {
		case isEnum:
			return classEnum
		case udtName == "citext":
			return classText
		}
	}
	return classOther
}

func (c *PostgresSource) bounded(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, c.timeout)
}

func (c *PostgresSource) allowedSchemas(ctx context.Context, db queryer) ([]string, error) {
	return queryStrings(ctx, db, c.timeout,
		`select nspname from pg_namespace
		 where nspname not in ('pg_catalog', 'information_schema')
		   and nspname not like 'pg_toast%'
		   and nspname not like 'pg_temp\_%' escape '\'
		   and has_schema_privilege(oid, 'USAGE')
		 order by nspname`)
}

// defaultSchema is nil when no schema on the session's search_path exists.
func (c *PostgresSource) defaultSchema(ctx context.Context, db queryer) (*string, error) {
	ctx, cancel := c.bounded(ctx)
	defer cancel()
	// database/sql scans NULL into a nil *string.
	var name *string
	if err := db.QueryRowContext(ctx, "select current_schema()").Scan(&name); err != nil {
		return nil, err
	}
	return name, nil
}

// resolveSchema runs in the operation transaction to prevent pool-session drift
// (`spec/protocol.md` §5).
func (c *PostgresSource) resolveSchema(ctx context.Context, db queryer, requested *string) (string, error) {
	schemas, err := c.allowedSchemas(ctx, db)
	if err != nil {
		return "", err
	}
	return c.resolveSchemaAmong(ctx, db, schemas, requested)
}

// resolveSchemaAmong is resolveSchema against a schema list already fetched
// in this transaction.
func (c *PostgresSource) resolveSchemaAmong(ctx context.Context, db queryer, schemas []string, requested *string) (string, error) {
	return pickSchema(schemas, requested, func() (*string, error) { return c.defaultSchema(ctx, db) })
}

// pgListedRelkindSQL is the relations GET /api/tables lists, and so the
// allow-list every route checks (spec/protocol.md §5.2): base, partitioned and
// foreign tables, views and materialized views, whether or not the role can
// read them.
const pgListedRelkindSQL = `c.relkind in ('r', 'p', 'v', 'm', 'f')`

func pgTableKind(relkind string) TableKind {
	switch relkind {
	case "v":
		return KindView
	case "m":
		return KindMaterializedView
	}
	return KindTable
}

// pgReadableColumnsSQL lists each column of the relation $1 (an OID) the role
// can see, in table order, as a pgColumn. x is the column's type or a domain's
// base type, e an array's element type or x;
// docs/adapter-decisions/postgres.md §5.4.2 ("What has no comparison") explains
// type_fact, §5.4.1 the use of pg_attribute. Collation 100 is the database's
// default.
const pgReadableColumnsSQL = `with own(fact, typ) as (
  select o.oprname::text, o.oprleft
    from pg_operator o
   where o.oprname in ('=', '~~') and (o.oprname = '~~' or o.oprleft = o.oprright)
     and pg_operator_is_visible(o.oid)
  union all
  select am.amname::text, oc.opcintype
    from pg_opclass oc
    join pg_am am on am.oid = oc.opcmethod
   where oc.opcdefault and am.amname in ('btree', 'hash')
), type_fact(fact, typ) as (
  select fact, typ from own
  union all
  select own.fact, k.castsource
    from own
    join pg_cast k on k.casttarget = own.typ
   where k.castmethod = 'b' and k.castcontext = 'i'
)
select a.attname::text as name,
       x.typtype::text as base_kind, x.typname::text as base_name, nx.nspname::text as base_schema,
       x.typelem <> 0 and x.typlen = -1 as is_array,
       format_type(x.oid, null) as sql_name,
       e.typtype::text as element_kind,
       e.oid in (select typ from type_fact where fact = 'btree') as element_ordered,
       case when e.typtype = 'c' or e.typarray = x.oid then (
         with recursive part(typ) as (
           select x.oid
           union
           select inner_type.typ
             from part
             join pg_type p on p.oid = part.typ
             cross join lateral (
               select p.typbasetype where p.typtype = 'd'
               union all
               select i.oid from pg_type i
                where p.typlen = -1 and i.oid = p.typelem and i.typarray = p.oid
               union all
               select m.atttypid from pg_attribute m
                where p.typtype = 'c' and m.attrelid = p.typrelid
                  and m.attnum > 0 and not m.attisdropped
             ) inner_type(typ))
         select coalesce(bool_and(
                  p.typtype in ('e', 'r', 'm')
                  or p.oid in (select typ from type_fact where fact in ('btree', 'hash'))), true)
           from part
           join pg_type p on p.oid = part.typ
          where p.typtype not in ('c', 'd')
            and not exists (select 1 from pg_type i
                             where p.typlen = -1 and i.oid = p.typelem and i.typarray = p.oid))
       when t.typtype = 'd' and x.typtype = 'e' then false
       else e.typtype in ('e', 'r', 'm')
            or e.oid in (select typ from type_fact where fact = '=')
       end as has_equality,
       x.oid <> 'pg_catalog.bytea'::regtype
         and x.oid in (select typ from type_fact where fact = '~~') as has_like,
       has_type_privilege(x.oid, 'USAGE')
         and has_schema_privilege(x.typnamespace, 'USAGE') as usable,
       format_type(a.atttypid, a.atttypmod) as type_name,
       col_description(a.attrelid, a.attnum::int) as comment,
       (select case when n.nspname = 'pg_catalog' then co.collname
                    else n.nspname || '.' || co.collname end
          from pg_collation co
          join pg_namespace n on n.oid = co.collnamespace
         where co.oid = a.attcollation and a.attcollation not in (0, 100)) as collation
from pg_attribute a
join pg_class c on c.oid = a.attrelid
join pg_type t on t.oid = a.atttypid
join pg_type x on x.oid = case when t.typtype <> 'd' then t.oid else (
  with recursive base(typ) as (
    select t.typbasetype
    union all
    select p.typbasetype from base join pg_type p on p.oid = base.typ where p.typtype = 'd')
  select base.typ from base join pg_type p on p.oid = base.typ where p.typtype <> 'd') end
join pg_namespace nx on nx.oid = x.typnamespace
join pg_type e on e.oid = case when x.typelem <> 0 and x.typlen = -1 then x.typelem else x.oid end
where a.attrelid = $1 and a.attnum > 0 and not a.attisdropped
  and has_column_privilege(c.oid, a.attnum, 'SELECT')
order by a.attnum`

// pgColumn is one row of pgReadableColumnsSQL: a readable column and its type.
type pgColumn struct {
	name string
	// baseKind is pg_type.typtype of the column's type, or of its domain's base
	// type: b base, e enum, r range, m multirange, c composite, p pseudo.
	baseKind, baseName, baseSchema string
	isArray                        bool
	// sqlName is format_type(base, null): integer, timestamp with time zone.
	sqlName string
	// elementKind is baseKind, or the element type's when the type is an array.
	elementKind string
	// elementOrdered: the type, or its element type, has a default B-tree class.
	elementOrdered bool
	// hasEquality: Postgres can compare two values of the type for equality.
	hasEquality bool
	// hasLike: the search path has a LIKE for the type that reads what the grid shows.
	hasLike bool
	// usable: the role may name the type in a cast (USAGE on it and its schema).
	usable bool
	// typeName is format_type(type, typmod): character varying(255).
	typeName  string
	comment   sql.NullString
	collation sql.NullString
}

// dataType is information_schema.columns.data_type: ARRAY, a pg_catalog
// type's SQL name, or USER-DEFINED.
func (c pgColumn) dataType() string {
	switch {
	case c.isArray:
		return "ARRAY"
	case c.baseSchema == "pg_catalog":
		return c.sqlName
	}
	return "USER-DEFINED"
}

// isOrdered reports whether ORDER BY accepts the type, an array's element type
// counting.
func (c pgColumn) isOrdered() bool {
	switch c.elementKind {
	case "e", "r", "m":
		return true
	case "b":
		return c.elementOrdered
	}
	return false
}

func (c pgColumn) comparison() comparison {
	switch {
	case !c.usable:
		return compareText
	case !c.hasEquality:
		return compareTextEquality
	}
	return compareNative
}

// colMeta is the column without its keys, which its type does not decide. The
// cast names a domain's base type, since a cast to the domain would run its
// checks.
func (c pgColumn) colMeta() colMeta {
	col := colMeta{
		name: c.name, typeName: c.typeName,
		class:      pgColumnClass(c.dataType(), c.baseName, c.baseKind == "e"),
		comparison: c.comparison(),
		nativeLike: c.usable && c.hasLike,
		cast:       quoteIdent(c.baseSchema) + "." + quoteIdent(c.baseName),
		textTies:   !c.isOrdered(),
		comment:    c.comment.String,
	}
	if c.collation.Valid {
		col.collation = &c.collation.String
	}
	return col
}

// readableColumns runs pgReadableColumnsSQL for the relation oid. With none to
// return, a query on the table gets the database's own refusal; a table that
// really has no columns passes it.
func readableColumns(ctx context.Context, db queryer, schema, table string, oid int) ([]pgColumn, error) {
	columns, err := scanReadableColumns(ctx, db, oid)
	if err != nil || len(columns) > 0 {
		return columns, err
	}
	var one int
	err = db.QueryRowContext(ctx, "select 1 from "+quoteIdent(schema)+"."+quoteIdent(table)+" limit 1").Scan(&one)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, pgQueryError(err, false)
	}
	return nil, nil
}

func scanReadableColumns(ctx context.Context, db queryer, oid int) ([]pgColumn, error) {
	rows, err := db.QueryContext(ctx, pgReadableColumnsSQL, oid)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []pgColumn
	for rows.Next() {
		var c pgColumn
		if err := scanFields(rows,
			field{"name", &c.name},
			field{"base_kind", &c.baseKind}, field{"base_name", &c.baseName}, field{"base_schema", &c.baseSchema},
			field{"is_array", &c.isArray}, field{"sql_name", &c.sqlName},
			field{"element_kind", &c.elementKind}, field{"element_ordered", &c.elementOrdered},
			field{"has_equality", &c.hasEquality}, field{"has_like", &c.hasLike},
			field{"usable", &c.usable}, field{"type_name", &c.typeName},
			field{"comment", &c.comment}, field{"collation", &c.collation}); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// listedTableOID resolves table to its OID iff ListTables lists it in schema:
// the check every table-scoped operation needs before touching
// request-supplied SQL. Shares ListTables' pgListedRelkindSQL, so the gate and
// the listing stay in lockstep (docs/adapter-decisions.md §5.2/§5.3).
func (c *PostgresSource) listedTableOID(ctx context.Context, db queryer, schema, table string) (int, error) {
	t, err := c.listedTable(ctx, db, schema, table)
	return t.oid, err
}

// pgTable is a table listedTable found.
type pgTable struct {
	oid int
	// unkeyedParent is an inheritance parent that is not partitioned: Postgres
	// doesn't enforce its keys across its children, so they can't break ties
	// or mark a key (docs/adapter-decisions.md, inheritance parents).
	unkeyedParent bool
}

// listedTable is listedTableOID, with the facts tableMeta needs.
func (c *PostgresSource) listedTable(ctx context.Context, db queryer, schema, table string) (pgTable, error) {
	// Postgres text can never hold a NUL byte, so no real relname could ever
	// match one; short-circuit before it reaches the driver, which otherwise
	// throws its own encoding error ahead of the query ever getting a chance
	// to just say "no match" (spec/protocol.md §5.2).
	if strings.ContainsRune(table, 0) {
		return pgTable{}, &NotAllowedError{Kind: NotAllowedTable, What: fmt.Sprintf("table %q", table)}
	}
	ctx, cancel := c.bounded(ctx)
	defer cancel()
	var t pgTable
	if err := db.QueryRowContext(ctx,
		`select c.oid, exists (select 1 from pg_inherits inh join pg_class parent on parent.oid = inh.inhparent
		                       where inh.inhparent = c.oid and parent.relkind <> 'p')
		 from pg_class c
		 join pg_namespace n on n.oid = c.relnamespace
		 where n.nspname = $1 and c.relname = $2 and `+pgListedRelkindSQL, schema, table).Scan(&t.oid, &t.unkeyedParent); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return pgTable{}, &NotAllowedError{Kind: NotAllowedTable, What: fmt.Sprintf("table %q", table)}
		}
		return pgTable{}, err
	}
	return t, nil
}

// columnType returns the data_type of column, which must exactly match a
// readable column of the table oid.
func (c *PostgresSource) columnType(ctx context.Context, db queryer, schema, table string, oid int, column string) (string, error) {
	ctx, cancel := c.bounded(ctx)
	defer cancel()
	columns, err := readableColumns(ctx, db, schema, table, oid)
	if err != nil {
		return "", err
	}
	for _, col := range columns {
		if col.name == column {
			return col.dataType(), nil
		}
	}
	return "", &NotAllowedError{Kind: NotAllowedColumn, What: fmt.Sprintf("column %q", column)}
}

// pgApproxRowsSQL is pg_class c's row estimate, summed over an inheritance
// parent's descendants (docs/adapter-decisions.md, inheritance parents). A
// partitioned table has no rows of its own, and ANALYZE sets its estimate to
// the whole tree's, so partitioned members are left out of the sum.
const pgApproxRowsSQL = `case when c.relhassubclass then (
   with recursive tree(oid) as (
     select c.oid union select i.inhrelid from pg_inherits i join tree on i.inhparent = tree.oid)
   select coalesce(case when bool_and(d.reltuples < 0) then -1 else sum(greatest(d.reltuples, 0)) end, -1)
     from tree join pg_class d on d.oid = tree.oid and d.relkind <> 'p')
 else c.reltuples end::bigint`

// tableMeta reads a table already found by listedTable, which
// supplies oid.
func (c *PostgresSource) tableMeta(ctx context.Context, tx queryer, schema, table string, found pgTable) (tableMeta, error) {
	metaCtx, cancel := c.bounded(ctx)
	defer cancel()
	columns, err := readableColumns(metaCtx, tx, schema, table, found.oid)
	if err != nil {
		return tableMeta{}, err
	}
	meta := tableMeta{schema: schema, name: table}
	for _, c := range columns {
		meta.columns = append(meta.columns, c.colMeta())
	}

	keys, err := pgKeyFactsOf(metaCtx, tx, found.oid)
	if err != nil {
		return tableMeta{}, err
	}
	pk, fk := pgKeyColumns(keys.constraints, schema, found.unkeyedParent)
	uniqueKeys := pgUniqueKeys(keys.indexes, found.unkeyedParent)
	if primaryKeyIsPartial(meta.columns, uniqueKeys) {
		pk = nil
	}
	for i := range meta.columns {
		col := &meta.columns[i]
		col.key, col.references = joinKeyOf(col.name, pk, fk)
	}
	meta.orderKeys = tieBreakKeys(meta.columns, uniqueKeys)
	return meta, nil
}

// pgConstraintRowsSQL lists each primary key, unique, foreign key and check
// constraint of the table $1: one row per key column, paired with the
// referenced column for a foreign key, and one row for a check. pg_constraint
// has no privilege filter, so a role that doesn't own the table still sees
// its keys.
const pgConstraintRowsSQL = `select con.contype::text as kind, con.conname::text as name, a.attname::text as column,
       rn.nspname::text as ref_schema, rc.relname::text as ref_table,
       rc.relkind::text as ref_kind, ra.attname::text as ref_column,
       coalesce(has_schema_privilege(rc.relnamespace, 'USAGE'), false) as ref_schema_listed,
       exists (select 1 from pg_constraint par
               where par.oid = con.conparentid and par.conrelid = con.conrelid) as partition_copy,
       con.confdeltype::text as on_delete, con.confupdtype::text as on_update,
       case when con.contype = 'c' then pg_get_expr(con.conbin, con.conrelid) end
         as check_expression
from pg_constraint con
left join lateral unnest(con.conkey, con.confkey) with ordinality k(attnum, ref_attnum, n)
       on con.contype <> 'c'
left join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum
left join pg_class rc on rc.oid = con.confrelid
left join pg_namespace rn on rn.oid = rc.relnamespace
left join pg_attribute ra on ra.attrelid = con.confrelid and ra.attnum = k.ref_attnum
where con.conrelid = $1 and con.contype in ('p', 'u', 'f', 'c')
order by con.contype, con.conname, k.n`

// pgConstraintRow is one row of pgConstraintRowsSQL.
type pgConstraintRow struct {
	// kind is pg_constraint.contype: p, u, f or c.
	kind, name string
	// column is the key column; not valid for a check.
	column sql.NullString
	// A foreign key's referenced schema, table, relkind and column.
	refSchema, refTable, refKind, refColumn sql.NullString
	// refSchemaListed: the role has USAGE on the referenced schema, so §5.7
	// lists it.
	refSchemaListed bool
	// partitionCopy is a copy Postgres makes on this table for each partition
	// of a referenced partitioned table; the constraint it copies is on this
	// table too.
	partitionCopy      bool
	onDelete, onUpdate string
	checkExpression    sql.NullString
}

// pgIndexPartsSQL lists each key column of every index of the table $1,
// INCLUDE columns left out. An expression part has no attname, so its text
// comes from pg_get_indexdef. pg_index has no privilege filter, unlike
// information_schema, so a role with only SELECT still sees the keys.
const pgIndexPartsSQL = `select ic.relname::text as index, am.amname::text as method, ix.indisunique as unique,
       ix.indisprimary as primary, ix.indisvalid as valid,
       pg_get_expr(ix.indpred, ix.indrelid) as predicate,
       a.attname::text as column,
       case when a.attname is null then pg_get_indexdef(ix.indexrelid, k.n::int, true) end
         as expression,
       coalesce(a.attnotnull, false) as not_null,
       coalesce(ix.indcollation[k.n::int - 1] = a.attcollation, false) as own_collation
from pg_index ix
join pg_class ic on ic.oid = ix.indexrelid
join pg_am am on am.oid = ic.relam
cross join lateral unnest(ix.indkey::int2[]) with ordinality k(attnum, n)
left join pg_attribute a on a.attrelid = ix.indrelid and a.attnum = k.attnum
where ix.indrelid = $1 and k.n <= ix.indnkeyatts
order by ic.relname, k.n`

// pgIndexPart is one row of pgIndexPartsSQL.
type pgIndexPart struct {
	index, method          string
	unique, primary, valid bool
	predicate, column      sql.NullString
	expression             sql.NullString
	notNull                bool
	// ownCollation: the index compares this column in the column's own
	// collation.
	ownCollation bool
}

// pgKeyFacts is a table's constraints and indexes, read once for every route
// that needs its keys.
type pgKeyFacts struct {
	constraints []pgConstraintRow
	indexes     []pgIndexPart
}

func pgKeyFactsOf(ctx context.Context, tx queryer, oid int) (pgKeyFacts, error) {
	var out pgKeyFacts
	rows, err := tx.QueryContext(ctx, pgConstraintRowsSQL, oid)
	if err != nil {
		return out, err
	}
	for rows.Next() {
		var r pgConstraintRow
		if err := scanFields(rows,
			field{"kind", &r.kind}, field{"name", &r.name}, field{"column", &r.column},
			field{"ref_schema", &r.refSchema}, field{"ref_table", &r.refTable},
			field{"ref_kind", &r.refKind}, field{"ref_column", &r.refColumn},
			field{"ref_schema_listed", &r.refSchemaListed}, field{"partition_copy", &r.partitionCopy},
			field{"on_delete", &r.onDelete}, field{"on_update", &r.onUpdate},
			field{"check_expression", &r.checkExpression}); err != nil {
			rows.Close()
			return out, err
		}
		out.constraints = append(out.constraints, r)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return out, err
	}

	rows, err = tx.QueryContext(ctx, pgIndexPartsSQL, oid)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var p pgIndexPart
		if err := scanFields(rows,
			field{"index", &p.index}, field{"method", &p.method}, field{"unique", &p.unique},
			field{"primary", &p.primary}, field{"valid", &p.valid}, field{"predicate", &p.predicate},
			field{"column", &p.column}, field{"expression", &p.expression},
			field{"not_null", &p.notNull}, field{"own_collation", &p.ownCollation}); err != nil {
			return out, err
		}
		out.indexes = append(out.indexes, p)
	}
	return out, rows.Err()
}

// pgStructureIndexes is the /api/tables/structure indexes: every index, valid
// or not.
func pgStructureIndexes(parts []pgIndexPart) []IndexInfo {
	out := []IndexInfo{}
	for _, p := range parts {
		column := p.column.String
		if !p.column.Valid {
			column = p.expression.String
		}
		out = append(out, IndexInfo{
			Name: p.index, Columns: []string{column}, Unique: p.unique, Method: p.method,
			Predicate: p.predicate.String,
		})
	}
	return mergeRuns(out, sameIndex, mergeIndex)
}

// pgForeignKey is one foreign key and the first of its rows.
type pgForeignKey struct {
	fk  ConstraintFK
	row pgConstraintRow
}

// pgForeignKeys groups a foreign key's rows into one constraint each,
// partition copies left out. schema is the table's own, which a reference
// omits.
func pgForeignKeys(rows []pgConstraintRow, schema string) []pgForeignKey {
	var out []pgForeignKey
	for _, r := range rows {
		if r.kind != "f" || r.partitionCopy {
			continue
		}
		pair := ColumnPair{From: r.column.String, To: r.refColumn.String}
		if n := len(out); n > 0 && out[n-1].fk.Name == r.name {
			out[n-1].fk.Columns = append(out[n-1].fk.Columns, pair)
			continue
		}
		fk := ConstraintFK{
			Name: r.name, Table: r.refTable.String,
			Columns:  []ColumnPair{pair},
			OnDelete: fkActionPG(r.onDelete), OnUpdate: fkActionPG(r.onUpdate),
		}
		if r.refSchema.String != schema {
			fk.Schema = r.refSchema.String
		}
		out = append(out, pgForeignKey{fk, r})
	}
	return out
}

// pgStructureConstraints is the /api/tables/structure constraints, as
// declared: an inheritance parent's primary key included.
func pgStructureConstraints(rows []pgConstraintRow, schema string) Constraints {
	out := newStructure().Constraints
	for _, r := range rows {
		switch r.kind {
		case "p":
			if out.PrimaryKey == nil {
				out.PrimaryKey = &ConstraintPK{Name: r.name}
			}
			out.PrimaryKey.Columns = append(out.PrimaryKey.Columns, r.column.String)
		case "u":
			out.Unique = append(out.Unique, ConstraintUnique{Name: r.name, Columns: []string{r.column.String}})
		case "c":
			out.Check = append(out.Check, ConstraintCheck{Name: r.name, Expression: r.checkExpression.String})
		}
	}
	out.Unique = mergeRuns(out.Unique, sameUnique, mergeUnique)
	for _, f := range pgForeignKeys(rows, schema) {
		out.ForeignKeys = append(out.ForeignKeys, f.fk)
	}
	return out
}

// pgKeyColumns is the grid's key markers (spec/protocol.md §5.4.1): the
// primary key's columns, and each single-column foreign key to a table in a
// listed schema. Composite foreign keys are left out.
func pgKeyColumns(rows []pgConstraintRow, schema string, unkeyedParent bool) (map[string]bool, map[string]ColumnRef) {
	pk := map[string]bool{}
	if !unkeyedParent {
		for _, r := range rows {
			if r.kind == "p" {
				pk[r.column.String] = true
			}
		}
	}
	fk := map[string]ColumnRef{}
	for _, f := range pgForeignKeys(rows, schema) {
		linkable := (f.row.refKind.String == "r" || f.row.refKind.String == "p") && f.row.refSchemaListed
		if len(f.fk.Columns) != 1 || !linkable {
			continue
		}
		fk[f.fk.Columns[0].From] = ColumnRef{Table: f.fk.Table, Column: f.fk.Columns[0].To, Schema: f.fk.Schema}
	}
	return pk, fk
}

// keyPartUsable reports whether a key column can break ties: a plain column
// of an index that is not partial, and for a unique index other than the
// primary key, NOT NULL and in its column's own collation, so the key is
// unique under the order by.
func keyPartUsable(primary, partial, isColumn, notNull, ownCollation bool) bool {
	return isColumn && !partial && (primary || (notNull && ownCollation))
}

// pgUniqueKeys lists the primary key and every valid unique index that can
// break ties.
func pgUniqueKeys(parts []pgIndexPart, unkeyedParent bool) []uniqueKey {
	if unkeyedParent {
		return nil
	}
	var keyParts []keyPart
	for _, p := range parts {
		if !p.unique || !p.valid {
			continue
		}
		keyParts = append(keyParts, keyPart{
			index: p.index, primary: p.primary, column: p.column.String,
			usable: keyPartUsable(p.primary, p.predicate.Valid, p.column.Valid, p.notNull, p.ownCollation),
		})
	}
	return groupUniqueKeys(keyParts)
}

// beginRead opens the read-only transaction every operation runs on. The
// caller only ever rolls it back: a commit would keep a row that a foreign
// table wrote on another server (docs/adapter-decisions/postgres.md §6). Dates
// render in ISO form, so a cell's text reads back (spec/protocol.md §5.4.2). Compiling the
// column query would cost more than running it
// (docs/adapter-decisions/postgres.md §6). The server
// timeout still holds if the driver's cancel request on a context deadline
// never reaches Postgres. One statement, since a host's driver may prepare
// every query.
func (c *PostgresSource) beginRead(ctx context.Context) (*sql.Tx, error) {
	tx, err := c.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, &connectionError{err}
	}
	timeout := strconv.FormatInt(c.timeout.Milliseconds(), 10)
	if _, err := tx.ExecContext(ctx, "select set_config('datestyle', 'ISO', true), set_config('jit', 'off', true), set_config('statement_timeout', $1, true)", timeout); err != nil {
		tx.Rollback()
		return nil, err
	}
	return tx, nil
}

// QueryJoin serves GET /api/tables/join (spec/protocol.md §5.11): every
// lookup and the select run on one read-only transaction.
func (c *PostgresSource) QueryJoin(ctx context.Context, schema *string, spec JoinSpec, opts JoinOpts) (JoinData, error) {
	tx, err := c.beginRead(ctx)
	if err != nil {
		return JoinData{}, err
	}
	defer tx.Rollback()

	plan, realSchema, err := c.planJoinInTx(ctx, tx, schema, spec, opts)
	if err != nil {
		return JoinData{}, err
	}

	// The statement is built from catalog names and generated aliases
	// only; every value is a bound $N parameter.
	body, values := buildJoinSelect(plan, pgJoinDialect)
	args := make([]interface{}, 0, 2+len(values))
	args = append(args, opts.Limit+1, opts.Offset)
	for _, v := range values {
		args = append(args, v)
	}
	query := "select " + body
	queryCtx, cancel := c.bounded(ctx)
	defer cancel()
	rows, err := tx.QueryContext(queryCtx, query, args...)
	if err != nil {
		return JoinData{}, pgPageError(err, query, opts.Sort, plan.compares())
	}
	defer rows.Close()
	out, hasMore, err := scanJoinPage(rows, plan.labels, opts.Limit)
	if err != nil {
		return JoinData{}, pgPageError(err, query, opts.Sort, plan.compares())
	}
	rows.Close()
	return JoinData{Columns: plan.columnInfos(realSchema), Rows: out, HasMore: hasMore}, nil
}

// planJoinInTx resolves the request's schema and every table of spec on
// tx, then plans the join (spec/protocol.md §5.11.5).
func (c *PostgresSource) planJoinInTx(ctx context.Context, tx *sql.Tx, schema *string, spec JoinSpec, opts JoinOpts) (*joinPlan, string, error) {
	listed, err := c.allowedSchemas(ctx, tx)
	if err != nil {
		return nil, "", err
	}
	realSchema, err := c.resolveSchemaAmong(ctx, tx, listed, schema)
	if err != nil {
		return nil, "", err
	}
	refs := spec.TableRefs()
	schemas, err := tableSchemas(refs, realSchema, listed)
	if err != nil {
		return nil, "", err
	}
	metas := map[[2]string]tableMeta{}
	tables := make([]tableMeta, len(refs))
	for i, ref := range refs {
		key := [2]string{schemas[i], ref.Table}
		if _, ok := metas[key]; !ok {
			found, err := c.listedTable(ctx, tx, schemas[i], ref.Table)
			if err != nil {
				return nil, "", unknownJoinTable(err)
			}
			meta, err := c.tableMeta(ctx, tx, schemas[i], ref.Table, found)
			if err != nil {
				return nil, "", unknownJoinTable(err)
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
func (c *PostgresSource) CountTable(ctx context.Context, schema *string, table string, filter []Condition) (RowCount, error) {
	tx, err := c.beginRead(ctx)
	if err != nil {
		return RowCount{}, err
	}
	defer tx.Rollback()
	realSchema, err := c.resolveSchema(ctx, tx, schema)
	if err != nil {
		return RowCount{}, err
	}
	found, err := c.listedTable(ctx, tx, realSchema, table)
	if err != nil {
		return RowCount{}, err
	}
	meta, err := c.tableMeta(ctx, tx, realSchema, table, found)
	if err != nil {
		return RowCount{}, err
	}
	whereClause, values, err := tableWhereClause(filter, meta, pgJoinDialect, countFirstParam)
	if err != nil {
		return RowCount{}, err
	}
	// Identifiers are catalog-validated as in QueryTable; every value is a
	// bound $N parameter.
	query := fmt.Sprintf("select count(*) from %s.%s%s", quoteIdent(realSchema), quoteIdent(table), whereClause)
	return c.scanCount(ctx, tx, query, values, len(filter) > 0)
}

// CountJoin serves GET /api/tables/join/count (spec/protocol.md §5.12.2).
func (c *PostgresSource) CountJoin(ctx context.Context, schema *string, spec JoinSpec, filter []Condition) (RowCount, error) {
	tx, err := c.beginRead(ctx)
	if err != nil {
		return RowCount{}, err
	}
	defer tx.Rollback()
	plan, _, err := c.planJoinInTx(ctx, tx, schema, spec, JoinOpts{Filter: filter})
	if err != nil {
		return RowCount{}, err
	}
	// Built from catalog names and generated aliases only.
	body, values := buildJoinCount(plan, pgJoinDialect)
	return c.scanCount(ctx, tx, "select "+body, values, plan.compares())
}

// ValueCounts serves GET /api/tables/value-counts (spec/protocol.md §5.13.1).
func (c *PostgresSource) ValueCounts(ctx context.Context, schema *string, table, column string, filter []Condition) (ValueCounts, error) {
	tx, err := c.beginRead(ctx)
	if err != nil {
		return ValueCounts{}, err
	}
	defer tx.Rollback()
	realSchema, err := c.resolveSchema(ctx, tx, schema)
	if err != nil {
		return ValueCounts{}, err
	}
	found, err := c.listedTable(ctx, tx, realSchema, table)
	if err != nil {
		return ValueCounts{}, err
	}
	meta, err := c.tableMeta(ctx, tx, realSchema, table, found)
	if err != nil {
		return ValueCounts{}, err
	}
	// Identifiers are catalog-validated as in QueryTable; every value is a
	// bound $N parameter.
	from := quoteIdent(realSchema) + "." + quoteIdent(table)
	body, values, err := buildTableValueCounts(meta, from, column, filter, pgJoinDialect)
	if err != nil {
		return ValueCounts{}, err
	}
	return c.scanValueCounts(ctx, tx, "select "+body, values, column, len(filter) > 0)
}

// ValueCountsJoin serves GET /api/tables/join/value-counts (spec/protocol.md §5.13.2).
func (c *PostgresSource) ValueCountsJoin(ctx context.Context, schema *string, spec JoinSpec, columnJoin int, column string, filter []Condition) (ValueCounts, error) {
	tx, err := c.beginRead(ctx)
	if err != nil {
		return ValueCounts{}, err
	}
	defer tx.Rollback()
	plan, _, err := c.planJoinInTx(ctx, tx, schema, spec, JoinOpts{Filter: filter})
	if err != nil {
		return ValueCounts{}, err
	}
	// Built from catalog names and generated aliases only.
	body, values, err := buildJoinValueCounts(plan, pgJoinDialect, columnJoin, column)
	if err != nil {
		return ValueCounts{}, err
	}
	return c.scanValueCounts(ctx, tx, "select "+body, values, column, plan.compares())
}

// scanValueCounts runs a value-counts statement.
func (c *PostgresSource) scanValueCounts(ctx context.Context, tx *sql.Tx, query string, values []any, column string, compares bool) (ValueCounts, error) {
	queryCtx, cancel := c.bounded(ctx)
	defer cancel()
	mapErr := func(err error) error {
		if pgRefusesClause(err, query, "group by ") {
			return &UngroupableError{Column: column}
		}
		return pgQueryError(err, compares)
	}
	rows, err := tx.QueryContext(queryCtx, query, values...)
	if err != nil {
		return ValueCounts{}, mapErr(err)
	}
	defer rows.Close()
	out, err := scanValueCounts(rows)
	if err != nil {
		return ValueCounts{}, mapErr(err)
	}
	rows.Close()
	return out, nil
}

func (c *PostgresSource) scanCount(ctx context.Context, tx *sql.Tx, query string, values []any, compares bool) (RowCount, error) {
	queryCtx, cancel := c.bounded(ctx)
	defer cancel()
	var n RowCount
	if err := tx.QueryRowContext(queryCtx, query, values...).Scan(&n.Count); err != nil {
		return RowCount{}, pgQueryError(err, compares)
	}
	return n, nil
}

func (c *PostgresSource) Engine() Engine { return EnginePostgres }

func (c *PostgresSource) ListSchemas(ctx context.Context) (SchemaListing, error) {
	tx, err := c.beginRead(ctx)
	if err != nil {
		return SchemaListing{}, err
	}
	defer tx.Rollback()
	schemas, err := c.allowedSchemas(ctx, tx)
	if err != nil {
		return SchemaListing{}, err
	}
	def, err := c.defaultSchema(ctx, tx)
	if err != nil {
		return SchemaListing{}, err
	}
	return newSchemaListing(schemas, def), nil
}

func (c *PostgresSource) ListTables(ctx context.Context, schema *string) ([]TableInfo, error) {
	tx, err := c.beginRead(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	realSchema, err := c.resolveSchema(ctx, tx, schema)
	if err != nil {
		return nil, err
	}

	ctx, cancel := c.bounded(ctx)
	defer cancel()
	rows, err := tx.QueryContext(ctx,
		`select c.relname::text, c.relkind::text, obj_description(c.oid, 'pg_class')
		 from pg_class c
		 join pg_namespace n on n.oid = c.relnamespace
		 where n.nspname = $1 and `+pgListedRelkindSQL+`
		 order by c.relname`, realSchema)
	if err != nil {
		return nil, err
	}
	var out []TableInfo
	for rows.Next() {
		var name, relkind string
		var comment sql.NullString
		if err := rows.Scan(&name, &relkind, &comment); err != nil {
			rows.Close()
			return nil, err
		}
		t := TableInfo{Name: name, Kind: pgTableKind(relkind)}
		if comment.Valid {
			t.Comment = &comment.String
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
	return out, nil
}

// TableCounts serves GET /api/table-counts.
func (c *PostgresSource) TableCounts(ctx context.Context, schema *string) ([]CountEntry, error) {
	tx, err := c.beginRead(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	realSchema, err := c.resolveSchema(ctx, tx, schema)
	if err != nil {
		return nil, err
	}

	ctx, cancel := c.bounded(ctx)
	defer cancel()
	rows, err := tx.QueryContext(ctx,
		`select c.relname::text, `+pgApproxRowsSQL+`
		 from pg_class c
		 join pg_namespace n on n.oid = c.relnamespace
		 where n.nspname = $1 and `+pgListedRelkindSQL+`
		 order by c.relname`, realSchema)
	if err != nil {
		return nil, err
	}
	var out []CountEntry
	for rows.Next() {
		var entry CountEntry
		if err := rows.Scan(&entry.Table, &entry.ApproxRows); err != nil {
			rows.Close()
			return nil, err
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
	return out, nil
}

// pgRefusesClause reports whether Postgres refused the first term of clause for
// want of an operator (SQLSTATE 42883). A comparison the type lacks has the same
// code, so the error's position in query tells them apart.
func pgRefusesClause(err error, query, clause string) bool {
	pgErr, ok := asPgError(err)
	if !ok || pgErr.SQLState() != "42883" {
		return false
	}
	at, runes := pgErrorPosition(pgErr), []rune(query)
	return at > 0 && at <= len(runes) && strings.HasSuffix(string(runes[:at-1]), clause)
}

// pgPageError is pgQueryError for a page: a sort the column's type has no order
// for (json, xml, geometric types) is an UnsortableError.
func pgPageError(err error, query string, sort *string, compares bool) error {
	if sort != nil && pgRefusesClause(err, query, "order by ") {
		return &UnsortableError{Column: *sort}
	}
	return pgQueryError(err, compares)
}

// pgQueryError is queryError, with SELECT denied (42501) and SQLSTATE 55000 as
// not_readable (docs/adapter-decisions.md §5.2/§5.3).
func pgQueryError(err error, compares bool) error {
	code := ""
	pgErr, ok := asPgError(err)
	if ok {
		code = pgErr.SQLState()
	}
	if code == "42501" || code == "55000" {
		unreadable := &NotReadableError{Message: pgErrorMessage(pgErr)}
		if hint := pgErrorField(pgErr, "Hint"); hint != "" {
			unreadable.Message += ". " + hint
		}
		return unreadable
	}
	return queryError(err, compares, pgServerTrouble(code))
}

// pgServerTrouble goes by SQLSTATE class: connection, transaction rollback,
// resources, operator intervention (a shutdown) and system errors; and a lock
// not available, or damaged data or a damaged index.
func pgServerTrouble(code string) bool {
	for _, class := range []string{"08", "40", "53", "57", "58", "55P03", "XX001", "XX002"} {
		if strings.HasPrefix(code, class) {
			return true
		}
	}
	return false
}

// QueryTable serves GET /api/tables/data, checking schema, table, sort and filter
// columns against the live catalog first.
func (c *PostgresSource) QueryTable(ctx context.Context, schema *string, table string, opts QueryOpts) (TableData, error) {
	tx, err := c.beginRead(ctx)
	if err != nil {
		return TableData{}, err
	}
	defer tx.Rollback()

	realSchema, err := c.resolveSchema(ctx, tx, schema)
	if err != nil {
		return TableData{}, err
	}

	found, err := c.listedTable(ctx, tx, realSchema, table)
	if err != nil {
		return TableData{}, err
	}

	// The join route's lookup, so both routes report the same columns; its
	// names are the live catalog's, so they also serve as the allow-list.
	meta, err := c.tableMeta(ctx, tx, realSchema, table, found)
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
	// every value is a bound $N parameter.
	body, filterValues := buildJoinSelect(plan, pgJoinDialect)
	args := make([]interface{}, 0, 2+len(filterValues))
	args = append(args, opts.Limit, opts.Offset)
	for _, v := range filterValues {
		args = append(args, v)
	}
	query := "select " + body

	queryCtx, queryCancel := c.bounded(ctx)
	defer queryCancel()
	rows, err := tx.QueryContext(queryCtx, query, args...)
	if err != nil {
		return TableData{}, pgPageError(err, query, opts.Sort, plan.compares())
	}
	defer rows.Close()

	// A bad filter value can surface while rows stream, not only at the query.
	out, err := scanLabeledRows(rows, columnNames)
	if err != nil {
		return TableData{}, pgPageError(err, query, opts.Sort, plan.compares())
	}

	var totalApprox int64
	err = tx.QueryRowContext(queryCtx,
		`select `+pgApproxRowsSQL+` from pg_class c
		 join pg_namespace n on n.oid = c.relnamespace
		 where n.nspname = $1 and c.relname = $2`, realSchema, table).Scan(&totalApprox)
	if err != nil {
		return TableData{}, err
	}

	return TableData{Columns: columns, Rows: out, TotalApprox: totalApprox}, nil
}

// CommonValues serves GET /api/tables/common-values.
func (c *PostgresSource) CommonValues(ctx context.Context, schema *string, table, column string) ([]CommonValueEntry, error) {
	tx, err := c.beginRead(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	realSchema, err := c.resolveSchema(ctx, tx, schema)
	if err != nil {
		return nil, err
	}

	oid, err := c.listedTableOID(ctx, tx, realSchema, table)
	if err != nil {
		return nil, err
	}
	dataType, err := c.columnType(ctx, tx, realSchema, table, oid, column)
	if err != nil {
		return nil, err
	}

	ctx, cancel := c.bounded(ctx)
	defer cancel()

	// most_common_vals is anyarray; ::text::text[] reads it uniformly, and
	// NULL (no ANALYZE stats yet) unnests to zero rows. An inheritance parent
	// reads only its inherited row (docs/adapter-decisions.md, inheritance parents).
	rows, err := tx.QueryContext(ctx,
		`select t.val, t.freq
		 from pg_stats,
		      lateral unnest(most_common_vals::text::text[], most_common_freqs) as t(val, freq)
		 where schemaname = $1 and tablename = $2 and attname = $3
		   and inherited = exists (select 1 from pg_inherits where inhparent = $4)
		 order by t.freq desc`, realSchema, table, column, oid)
	if err != nil {
		return nil, err
	}
	var entries []CommonValueEntry
	for rows.Next() {
		var e CommonValueEntry
		if err := rows.Scan(&e.Value, &e.Freq); err != nil {
			rows.Close()
			return nil, err
		}
		entries = append(entries, e)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()

	// boolean's array-literal text form is "t"/"f", not "true"/"false" —
	// normalize to match QueryTable's rendering.
	if dataType == "boolean" {
		for i, e := range entries {
			switch e.Value {
			case "t":
				entries[i].Value = "true"
			case "f":
				entries[i].Value = "false"
			}
		}
	}
	if entries == nil {
		entries = []CommonValueEntry{}
	}
	return entries, nil
}

// foreignKeyPairsSQL expands a key aliased con (a pg_constraint row) into one
// row per column pair: referencing table rc in schema rn, its column fa, and
// the referenced column ta.
const foreignKeyPairsSQL = `
		 join pg_class rc on rc.oid = con.conrelid
		 join pg_namespace rn on rn.oid = rc.relnamespace
		 join lateral unnest(con.conkey, con.confkey) with ordinality
		      as k(from_attnum, to_attnum, n) on true
		 join pg_attribute fa on fa.attrelid = con.conrelid and fa.attnum = k.from_attnum
		 join pg_attribute ta on ta.attrelid = con.confrelid and ta.attnum = k.to_attnum`

// visibleForeignKeySQL keeps each foreign key of a table in a listed schema,
// once: conparentid = 0 leaves out the copy Postgres makes for every partition.
const visibleForeignKeySQL = `con.contype = 'f' and con.conparentid = 0 and rc.relkind in ('r', 'p')
		   and has_schema_privilege(rc.relnamespace, 'USAGE')`

// ReferencedBy serves GET /api/tables/referenced-by (spec/protocol.md §5.9).
func (c *PostgresSource) ReferencedBy(ctx context.Context, schema *string, table string) ([]ReferencedByEntry, error) {
	tx, err := c.beginRead(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	realSchema, err := c.resolveSchema(ctx, tx, schema)
	if err != nil {
		return nil, err
	}

	targetOID, err := c.listedTableOID(ctx, tx, realSchema, table)
	if err != nil {
		return nil, err
	}

	qctx, cancel := c.bounded(ctx)
	defer cancel()

	// pg_catalog, not information_schema: the reverse (confrelid) filter
	// over the standard-SQL views runs 20-40x slower on a large catalog
	// (docs/adapter-decisions.md §5.9). has_schema_privilege is the
	// per-referrer gate and works across schemas, so cross-schema
	// referrers are reported and gated without a separate allow-list pass.
	rows, err := tx.QueryContext(qctx,
		`select rn.nspname, rc.relname, con.conname, fa.attname as from_col, ta.attname as to_col
		 from pg_constraint con`+
			foreignKeyPairsSQL+`
		 where con.confrelid = $1 and `+visibleForeignKeySQL+`
		 order by rn.nspname, rc.relname, con.conname, k.n`, targetOID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var mapped []ReferencedByEntry
	for rows.Next() {
		var refSchema, refTable, constraint, fromCol, toCol string
		if err := rows.Scan(&refSchema, &refTable, &constraint, &fromCol, &toCol); err != nil {
			return nil, err
		}
		mapped = append(mapped, ReferencedByEntry{
			Table:      refTable,
			Schema:     otherSchema(refSchema, realSchema),
			Constraint: constraint,
			Columns:    []ColumnPair{{From: fromCol, To: toCol}},
		})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	return groupReferencedBy(mapped), nil
}

// ForeignKeys serves GET /api/foreign-keys (spec/protocol.md §5.14).
func (c *PostgresSource) ForeignKeys(ctx context.Context, schema *string) ([]ForeignKey, error) {
	tx, err := c.beginRead(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	realSchema, err := c.resolveSchema(ctx, tx, schema)
	if err != nil {
		return nil, err
	}

	qctx, cancel := c.bounded(ctx)
	defer cancel()

	// Both ends are in a schema §5.7 lists, so the diagram never leads out of
	// that list. schema_keys comes first: filtering on the schema name after
	// the joins checks privileges on every table in the database.
	rows, err := tx.QueryContext(qctx,
		`with schema_keys as (
		   select c.oid from pg_constraint c
		   join pg_class r on r.oid = c.conrelid
		   join pg_namespace n on n.oid = r.relnamespace
		   where n.nspname = $1 and c.contype = 'f'
		   union
		   select c.oid from pg_constraint c
		   join pg_class r on r.oid = c.confrelid
		   join pg_namespace n on n.oid = r.relnamespace
		   where n.nspname = $1 and c.contype = 'f')
		 select rn.nspname, rc.relname, con.conname, tn.nspname, tc.relname, fa.attname, ta.attname
		 from schema_keys join pg_constraint con on con.oid = schema_keys.oid`+
			foreignKeyPairsSQL+`
		 join pg_class tc on tc.oid = con.confrelid
		 join pg_namespace tn on tn.oid = tc.relnamespace
		 where `+visibleForeignKeySQL+`
		   and has_schema_privilege(tc.relnamespace, 'USAGE')
		 order by rn.nspname, rc.relname, con.conname, k.n`, realSchema)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var mapped []ForeignKey
	for rows.Next() {
		var key ForeignKey
		var fromSchema, toSchema string
		var pair ColumnPair
		if err := rows.Scan(&fromSchema, &key.Table, &key.Constraint, &toSchema, &key.References.Table, &pair.From, &pair.To); err != nil {
			return nil, err
		}
		key.Schema = otherSchema(fromSchema, realSchema)
		key.References.Schema = otherSchema(toSchema, realSchema)
		key.Columns = []ColumnPair{pair}
		mapped = append(mapped, key)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	return groupForeignKeys(mapped), nil
}

// fkActionPG maps pg_constraint.confdeltype/confupdtype to the fixed
// vocabulary of spec/protocol.md §5.10.
func fkActionPG(code string) string {
	switch code {
	case "c":
		return "CASCADE"
	case "r":
		return "RESTRICT"
	case "n":
		return "SET NULL"
	case "d":
		return "SET DEFAULT"
	}
	return "NO ACTION"
}

// Structure serves GET /api/tables/structure (spec/protocol.md §5.10).
func (c *PostgresSource) Structure(ctx context.Context, schema *string, table string) (Structure, error) {
	tx, err := c.beginRead(ctx)
	if err != nil {
		return Structure{}, err
	}
	defer tx.Rollback()

	realSchema, err := c.resolveSchema(ctx, tx, schema)
	if err != nil {
		return Structure{}, err
	}
	oid, err := c.listedTableOID(ctx, tx, realSchema, table)
	if err != nil {
		return Structure{}, err
	}

	qctx, cancel := c.bounded(ctx)
	defer cancel()
	keys, err := pgKeyFactsOf(qctx, tx, oid)
	if err != nil {
		return Structure{}, err
	}
	out := newStructure()
	out.Indexes = pgStructureIndexes(keys.indexes)
	out.Constraints = pgStructureConstraints(keys.constraints, realSchema)
	return out, nil
}
