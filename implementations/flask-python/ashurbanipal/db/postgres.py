"""Postgres DbSource implementation (`spec/protocol.md` §5)."""

from __future__ import annotations

import contextlib
from collections.abc import Iterator
from dataclasses import dataclass

import psycopg
from psycopg.abc import Buffer
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.types.string import TextLoader

from ..filter import PathStep
from ..join import (
    ARRAY,
    BINARY,
    BOOLEAN,
    JSON,
    OTHER,
    TEXT,
    UUID,
    VALUE_COUNTS_LIMIT,
    ColMeta,
    ColumnClass,
    Dialect,
    JoinData,
    JoinOpts,
    JoinPlan,
    JoinSpec,
    TableMeta,
    TypedCompare,
    UniqueKey,
    build_count,
    build_select,
    build_table_value_counts,
    build_value_counts,
    enum_class,
    group_unique_keys,
    plan_join,
    plan_table,
    table_schemas,
    table_where_clause,
    tie_break_keys,
    typed_class,
    unknown_join_table,
)
from . import (
    BAD_VALUE_SQLSTATES,
    CATALOG_TIMEOUT_SECS,
    UNDECODABLE,
    ColumnPair,
    ColumnRef,
    ConstraintCheck,
    ConstraintFk,
    ConstraintPk,
    ConstraintUnique,
    CountOpts,
    DbSource,
    Engine,
    FilterParseError,
    IndexInfo,
    NotAllowed,
    NotAllowedKind,
    QueryOpts,
    ReferencedBy,
    SchemaListing,
    Structure,
    TableData,
    TableInfo,
    TableKind,
    Ungroupable,
    Unsortable,
    ValueCounts,
    ValueCountsOpts,
    column_key,
    concat_columns,
    group_referenced_by,
    merge_runs,
    one_row,
    pick_schema,
    quote_ident,
    same_name,
    wrap_driver_errors,
)


class _LenientTextLoader(TextLoader):
    """Use the protocol sentinel when psycopg cannot decode text."""

    def load(self, data: Buffer) -> bytes | str:
        try:
            return super().load(data)
        except UnicodeDecodeError:
            return UNDECODABLE


def _json_path(expr: str, path: tuple[PathStep, ...], ph: str) -> tuple[str, list[str]]:
    """`(col -> ph::text -> ph::int ->> ph::text)`: one bind per step; the
    cast picks the key or index form of the operator, on json and jsonb alike."""
    parts = [
        f" {'->>' if i == len(path) - 1 else '->'} {ph}::{'int' if isinstance(s, int) else 'text'}"
        for i, s in enumerate(path)
    ]
    return f"({expr}{''.join(parts)})", [str(s) for s in path]


@contextlib.contextmanager
def _group_errors(column: str) -> Iterator[None]:
    """An undefined function in a value-counts statement is the column's type
    having no equality operator (json, xml, geometric types)."""
    try:
        yield
    except psycopg.errors.UndefinedFunction as exc:
        raise Ungroupable(column) from exc


@contextlib.contextmanager
def _select_errors(table: str, sort: str | None, filtered: bool) -> Iterator[None]:
    """Maps the select's privilege, unsortable-sort and bad-filter-value errors to
    their 400s; any other error propagates."""
    try:
        yield
    except (psycopg.errors.InsufficientPrivilege, psycopg.errors.ObjectNotInPrerequisiteState) as exc:
        # The allow-list already rejects tables the role can't SELECT; this is the
        # residual edge, as is 55000 (docs/adapter-decisions.md §5.2/§5.3).
        raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.NOT_READABLE) from exc
    except psycopg.errors.UndefinedFunction as exc:
        # With a sort, an undefined function is the sort column's type
        # having no ordering operator (json, xml, geometric types).
        if sort is None:
            raise
        raise Unsortable(sort) from exc
    except psycopg.Error as exc:
        # psycopg's str dumper rejects a NUL byte client-side, as a DataError
        # with no SQLSTATE (docs/adapter-decisions.md §5.4.2).
        client_side = exc.sqlstate is None and isinstance(exc, psycopg.DataError)
        if not filtered or not (client_side or exc.sqlstate in BAD_VALUE_SQLSTATES):
            raise
        raise FilterParseError(f"value invalid for this backend: {exc}") from exc


def _quote_ident(ident: str) -> str:
    # psycopg reads `%` anywhere in a query that has parameters, quoted names included.
    return quote_ident(ident).replace("%", "%%")


def _value_counts(group: str, text_tie: str | None, value: str, from_where: str) -> str:
    # collate "C" makes a text tie byte order, whatever the column's collation.
    tie = group if text_tie is None else f'{text_tie} collate "C"'
    return (
        f"{value} as v, n, group_count, total from (select {group} as k, {tie} as t, "
        f"count(*) as n, count(*) over () as group_count, (sum(count(*)) over ())::int8 as total "
        f"{from_where} group by {group} order by count(*) desc, {tie} nulls last limit {VALUE_COUNTS_LIMIT}) g "
        f"order by n desc, t nulls last"
    )


def _compares_bare(_col: ColMeta, op: str) -> bool:
    """IS [NOT] NULL tests the column itself, so a row type whose fields are
    all NULL (text `(,)`) is NULL; every other untyped op compares the text."""
    return op in ("IS NULL", "IS NOT NULL")


_JOIN_DIALECT = Dialect(
    quote=_quote_ident,
    render=lambda expr, _render: f"{expr}::text",
    cast_param=lambda ph, target: f"{ph}::{target}",
    placeholder="%s",
    ilike="native",
    json_path=_json_path,
    page="render-after-limit",
    compares_bare=_compares_bare,
    value_counts=_value_counts,
)

# The relations GET /api/tables lists, and so the allow-list every route checks
# (spec/protocol.md §5.2): base and partitioned tables, views and populated
# materialized views.
# Reading a materialized view created `with no data` fails until it is refreshed.
_LISTED_RELKIND_SQL = "c.relkind in ('r', 'p', 'v', 'm') and (c.relkind <> 'm' or c.relispopulated)"


def _table_kind(relkind: str) -> TableKind:
    if relkind == "v":
        return TableKind.VIEW
    if relkind == "m":
        return TableKind.MATERIALIZED_VIEW
    return TableKind.TABLE


# Each column of the relation %s (an OID) the role can see, in table order, as
# plain catalog facts (`PgColumnType` decides what they mean). Read from
# pg_attribute because information_schema.columns leaves out materialized
# views; the privilege filter is that view's own. The default collation (oid
# 100) is left out: it yields to an explicit one in a comparison, so it never
# clashes.
_READABLE_COLUMNS_SQL = """select a.attname::text,
       x.typtype::text, x.typname::text, nx.nspname::text,
       x.typelem <> 0 and x.typlen = -1,
       format_type(x.oid, null),
       e.typtype::text, e.typname::text, ne.nspname::text,
       exists (select 1 from pg_opclass oc
               join pg_am am on am.oid = oc.opcmethod
               where am.amname = 'btree' and oc.opcdefault and oc.opcintype = e.oid)
         or exists (select 1 from pg_cast k
                    join pg_opclass oc on oc.opcintype = k.casttarget and oc.opcdefault
                    join pg_am am on am.oid = oc.opcmethod and am.amname = 'btree'
                    where k.castsource = e.oid and k.castmethod = 'b'),
       has_type_privilege(x.oid, 'USAGE') and has_schema_privilege(x.typnamespace, 'USAGE'),
       format_type(a.atttypid, a.atttypmod),
       col_description(a.attrelid, a.attnum::int),
       (select case when n.nspname = 'pg_catalog' then co.collname
                    else n.nspname || '.' || co.collname end
          from pg_collation co
          join pg_namespace n on n.oid = co.collnamespace
         where co.oid = a.attcollation and a.attcollation not in (0, 100))
from pg_attribute a
join pg_class c on c.oid = a.attrelid
join pg_type t on t.oid = a.atttypid
join pg_type x on x.oid = case when t.typtype = 'd' then t.typbasetype else t.oid end
join pg_namespace nx on nx.oid = x.typnamespace
join pg_type e on e.oid = case when x.typelem <> 0 and x.typlen = -1 then x.typelem else x.oid end
join pg_namespace ne on ne.oid = e.typnamespace
where a.attrelid = %s and a.attnum > 0 and not a.attisdropped
  and (pg_has_role(c.relowner, 'USAGE')
       or has_column_privilege(c.oid, a.attnum, 'SELECT, INSERT, UPDATE, REFERENCES'))
order by a.attnum"""


@dataclass(frozen=True)
class PgType:
    """A `pg_type` row's kind, name and schema. `kind` is `pg_type.typtype`:
    `b` base, `d` domain, `e` enum, `r` range, `m` multirange, `c` composite,
    `p` pseudo."""

    kind: str
    name: str
    schema: str

    @property
    def in_pg_catalog(self) -> bool:
        return self.schema == "pg_catalog"


# `pg_catalog` types whose input is not a plain parse, so a bad value raises
# no class 22 error (docs/adapter-decisions.md, typed comparison).
_NO_PLAIN_INPUT = frozenset(
    {"tsquery", "tsvector", "pg_node_tree", "pg_ndistinct", "pg_dependencies", "pg_mcv_list"}
)


@dataclass(frozen=True)
class PgColumnType:
    """A column's type as the catalog reports it, resolved through one domain."""

    base: PgType  # the column's type, or its domain's base type
    is_array: bool
    sql_name: str  # format_type(base, null): integer, timestamp with time zone
    element: PgType  # base, or its element type when base is an array
    # element has a default B-tree class, of its own or of a type it is
    # binary-coercible to.
    element_ordered: bool
    usable: bool  # the role may name base in a cast: USAGE on the type and its schema

    @property
    def data_type(self) -> str:
        """`information_schema.columns.data_type`: `ARRAY`, a `pg_catalog`
        type's SQL name, or `USER-DEFINED`."""
        if self.is_array:
            return "ARRAY"
        return self.sql_name if self.base.in_pg_catalog else "USER-DEFINED"

    @property
    def is_enum(self) -> bool:
        return self.base.kind == "e"

    def compares_in_own_type(self) -> bool:
        """Whether comparison ops compare the column in its own type
        (`spec/protocol.md` §5.4.2): an enum, citext, or a pg_catalog range or
        B-tree-ordered base type, an array's element type counting. The reg*
        aliases look names up (docs/adapter-decisions.md)."""
        e = self.element
        match e.kind:
            case "e":
                own_type = True
            case "b" if e.name == "citext":
                own_type = True
            case "r" | "m":
                own_type = e.in_pg_catalog
            case "b":
                own_type = (
                    e.in_pg_catalog
                    and self.element_ordered
                    and not e.name.startswith("reg")
                    and e.name not in _NO_PLAIN_INPUT
                )
            case _:
                own_type = False
        return own_type and self.usable


@dataclass(frozen=True)
class _PgColumn:
    """One readable column of a relation."""

    name: str
    type: PgColumnType
    type_name: str  # format_type(type, typmod): character varying(255)
    comment: str | None
    collation: str | None


def _readable_columns(cur: psycopg.Cursor, oid: int) -> list[_PgColumn]:
    cur.execute(_READABLE_COLUMNS_SQL, (oid,))
    return [
        _PgColumn(
            name=name,
            type=PgColumnType(
                base=PgType(base_kind, base_name, base_schema),
                is_array=is_array,
                sql_name=sql_name,
                element=PgType(element_kind, element_name, element_schema),
                element_ordered=element_ordered,
                usable=usable,
            ),
            type_name=type_name,
            comment=comment,
            collation=collation,
        )
        for (
            name,
            base_kind,
            base_name,
            base_schema,
            is_array,
            sql_name,
            element_kind,
            element_name,
            element_schema,
            element_ordered,
            usable,
            type_name,
            comment,
            collation,
        ) in cur.fetchall()
    ]


# Each key column of every valid unique index of the relation %s, INCLUDE
# columns left out, with the facts `key_part_usable` needs; an expression part
# has no column. pg_index has no privilege filter, unlike information_schema,
# so a role with only SELECT still sees the key. None for an inheritance parent
# that is not partitioned (docs/adapter-decisions.md, inheritance parents).
_UNIQUE_KEY_PARTS_SQL = """select c.relname::text, i.indisprimary, i.indpred is not null, a.attname::text,
       coalesce(a.attnotnull, false),
       coalesce(i.indcollation[k.n::int - 1] = a.attcollation, false)
from pg_index i
join pg_class c on c.oid = i.indexrelid
cross join lateral unnest(i.indkey::int2[]) with ordinality k(attnum, n)
left join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
where i.indrelid = %s and i.indisunique and i.indisvalid and k.n <= i.indnkeyatts
  and not exists (select 1 from pg_inherits inh join pg_class parent on parent.oid = inh.inhparent
                  where inh.inhparent = i.indrelid and parent.relkind <> 'p')
order by c.relname, k.n"""


def key_part_usable(primary: bool, partial: bool, is_column: bool, not_null: bool, own_collation: bool) -> bool:
    """Whether a key column can break ties: a plain column of an index that is
    not partial, and for a unique index other than the primary key, NOT NULL
    and in its column's own collation, so the key is unique under the order by."""
    return is_column and not partial and (primary or (not_null and own_collation))


# `pg_class c`'s row estimate, summed over an inheritance parent's descendants
# (docs/adapter-decisions.md, inheritance parents). A partitioned table has no
# rows of its own, and ANALYZE sets its estimate to the whole tree's, so
# partitioned members are left out of the sum.
_APPROX_ROWS_SQL = (
    "case when c.relhassubclass then ( "
    "  with recursive tree(oid) as ( "
    "    select c.oid union select i.inhrelid from pg_inherits i join tree on i.inhparent = tree.oid) "
    "  select coalesce(case when bool_and(d.reltuples < 0) then -1 else sum(greatest(d.reltuples, 0)) end, -1) "
    "    from tree join pg_class d on d.oid = tree.oid and d.relkind <> 'p') "
    "else c.reltuples end::bigint"
)


def typed_compare(data_type: str) -> TypedCompare | None:
    """The typed filter comparison for an `information_schema.columns.data_type`
    (`spec/protocol.md` §5.4.2); the cast target matches the column's own type
    so `real` compares as `real`."""
    return _PG_TYPED.get(data_type)


_PG_TYPED: dict[str, TypedCompare] = {
    "smallint": TypedCompare("pg-numeric", "numeric", "int8"),
    "integer": TypedCompare("pg-numeric", "numeric", "int8"),
    "bigint": TypedCompare("pg-numeric", "numeric", "int8"),
    "numeric": TypedCompare("pg-numeric", "numeric"),
    "real": TypedCompare("pg-float", "real"),
    "double precision": TypedCompare("pg-float", "float8"),
    "date": TypedCompare("pg-date", "date"),
    "timestamp without time zone": TypedCompare("pg-timestamp", "timestamp"),
    "timestamp with time zone": TypedCompare("pg-timestamptz", "timestamptz"),
    "time without time zone": TypedCompare("pg-time", "time"),
    "time with time zone": TypedCompare("pg-timetz", "timetz"),
}


def column_compare(data_type: str, udt_schema: str, udt_name: str, typed: bool) -> TypedCompare | None:
    """The filter comparison for a column (`spec/protocol.md` §5.4.2): the
    hardcoded conversion for a number, float, temporal or time type, else a
    cast to the column's catalog type where `PgColumnType.compares_in_own_type`
    holds."""
    if (compare := typed_compare(data_type)) is not None:
        return compare
    return TypedCompare(None, f"{_quote_ident(udt_schema)}.{_quote_ident(udt_name)}") if typed else None


def column_class(data_type: str, udt_schema: str, udt_name: str, is_enum: bool) -> ColumnClass:
    """`spec/protocol.md` §5.11.2; the mapping is in `docs/adapter-decisions.md` §5.11."""
    if (typed := typed_class(typed_compare(data_type))) is not None:
        return typed
    if data_type in ("character varying", "character", "text"):
        return TEXT
    if data_type == "uuid":
        return UUID
    if data_type == "boolean":
        return BOOLEAN
    if data_type == "bytea":
        return BINARY
    if data_type in ("json", "jsonb"):
        return JSON
    if data_type == "ARRAY":
        return ARRAY
    if data_type == "USER-DEFINED":
        if is_enum:
            return enum_class(f"{udt_schema}.{udt_name}")
        if udt_name == "citext":
            return TEXT
    return OTHER


class PgSource(DbSource):
    engine: Engine = "postgres"

    def __init__(self, dsn: str):
        # Typed filters read values in ISO form, and a cell's text must be
        # one; appended so a DSN's own `options` (a search_path) still apply.
        params = conninfo_to_dict(dsn)
        params["options"] = f"{params.get('options', '')} -c datestyle=ISO".strip()
        self._dsn = make_conninfo("", **params)

    def _connect(self) -> psycopg.Connection:
        conn = psycopg.connect(self._dsn)
        # Each operation's implicit BEGIN is then BEGIN READ ONLY (`spec/protocol.md` §6).
        conn.read_only = True
        return conn

    @contextlib.contextmanager
    def _cursor(self, timeout_secs: float, *, lenient_text: bool = False) -> Iterator[psycopg.Cursor]:
        """One transaction whose statements are bounded by `timeout_secs` (`spec/protocol.md` §6)."""
        with self._connect() as conn:
            if lenient_text:
                # psycopg snapshots adapters when the cursor is created.
                conn.adapters.register_loader("text", _LenientTextLoader)
            with conn.cursor() as cur:
                cur.execute(f"SET LOCAL statement_timeout = '{int(timeout_secs)}s'")
                yield cur

    def _list_schemas(self, cur: psycopg.Cursor) -> list[str]:
        cur.execute(
            "select nspname from pg_namespace "
            "where nspname not in ('pg_catalog', 'information_schema') "
            "and nspname not like 'pg_toast%%' "
            "and nspname not like 'pg_temp\\_%%' escape '\\' "
            "and has_schema_privilege(nspname, 'USAGE') "
            "order by nspname"
        )
        return [row[0] for row in cur.fetchall()]

    def _default_schema(self, cur: psycopg.Cursor) -> str | None:
        # None when no schema on the session's search_path exists.
        cur.execute("select current_schema()")
        schema: str | None = one_row(cur)[0]
        return schema

    def _resolve_schema(self, cur: psycopg.Cursor, requested: str | None) -> str:
        return self._resolve_schema_among(cur, self._list_schemas(cur), requested)

    def _resolve_schema_among(self, cur: psycopg.Cursor, schemas: list[str], requested: str | None) -> str:
        """`_resolve_schema` against a schema list already fetched in this transaction."""
        return pick_schema(schemas, requested, lambda: self._default_schema(cur))

    def _readable_table_oid(self, cur: psycopg.Cursor, schema: str, table: str) -> int:
        # Resolves table to its OID iff list_tables would list it as readable
        # in schema — the single existence-and-privilege check every
        # table-scoped operation needs before touching request-supplied
        # SQL. Shares list_tables' _LISTED_RELKIND_SQL, so the gate and the
        # listing stay in lockstep (docs/adapter-decisions.md §5.2/§5.3).
        #
        # Postgres text can never hold a NUL byte, so no real relname could
        # ever match one; short-circuit before it reaches the driver, which
        # otherwise throws its own encoding error ahead of fetchone() ever
        # getting a chance to just say "no match" (spec/protocol.md §5.2).
        if "\0" in table:
            raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.TABLE)
        cur.execute(
            "select c.oid from pg_class c "
            "join pg_namespace n on n.oid = c.relnamespace "
            f"where n.nspname = %s and c.relname = %s and {_LISTED_RELKIND_SQL} "
            "  and has_table_privilege(c.oid, 'SELECT')",
            (schema, table),
        )
        row = cur.fetchone()
        if row is None:
            raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.TABLE)
        oid: int = row[0]
        return oid

    def _column_type(self, cur: psycopg.Cursor, oid: int, column: str) -> str:
        """The data_type of `column`, which must exactly match a readable column of the table `oid`."""
        for col in _readable_columns(cur, oid):
            if col.name == column:
                return col.type.data_type
        raise NotAllowed(f"column {column!r}", kind=NotAllowedKind.COLUMN)

    def _key_metadata(self, cur: psycopg.Cursor, schema: str, oid: int) -> tuple[set[str], dict[str, ColumnRef]]:
        """Read pg_constraint, which has no privilege filter, so a role that
        doesn't own the table still sees its keys. Composite foreign keys, and
        ones whose target the role can't open, are left out (`spec/protocol.md` §5.4.1).
        An inheritance parent reports no primary key (docs/adapter-decisions.md, inheritance parents).
        A FK to a partitioned table is cloned onto this table once per
        referenced partition; the `not exists` drops those clones."""
        cur.execute(
            "select con.contype = 'p', a.attname::text, rn.nspname::text, rc.relname::text, ra.attname::text "
            "from pg_constraint con "
            "cross join lateral unnest(con.conkey) k(attnum) "
            "join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum "
            "left join pg_class rc on con.contype = 'f' and rc.oid = con.confrelid "
            "left join pg_namespace rn on rn.oid = rc.relnamespace "
            "left join pg_attribute ra on ra.attrelid = rc.oid and ra.attnum = con.confkey[1] "
            "where con.conrelid = %s "
            "  and ((con.contype = 'p' "
            "        and not exists (select 1 from pg_inherits inh "
            "                        join pg_class parent on parent.oid = inh.inhparent "
            "                        where inh.inhparent = con.conrelid and parent.relkind <> 'p')) "
            "       or (con.contype = 'f' and cardinality(con.conkey) = 1 and rc.relkind in ('r', 'p') "
            "           and not exists (select 1 from pg_constraint par "
            "                           where par.oid = con.conparentid and par.conrelid = con.conrelid) "
            "           and has_schema_privilege(rc.relnamespace, 'USAGE') "
            "           and has_table_privilege(rc.oid, 'SELECT')))",
            (oid,),
        )
        pk_columns: set[str] = set()
        fk_columns: dict[str, ColumnRef] = {}
        for primary, column, ref_schema, ref_table, ref_column in cur.fetchall():
            if primary:
                pk_columns.add(column)
            elif ref_schema is not None and ref_table is not None and ref_column is not None:
                fk_columns[column] = ColumnRef(
                    table=ref_table,
                    column=ref_column,
                    schema=ref_schema if ref_schema != schema else None,
                )
        return pk_columns, fk_columns

    @wrap_driver_errors(psycopg.Error)
    def list_schemas(self) -> SchemaListing:
        with self._cursor(CATALOG_TIMEOUT_SECS) as cur:
            return SchemaListing(self._list_schemas(cur), self._default_schema(cur))

    @wrap_driver_errors(psycopg.Error)
    def list_tables(self, schema: str | None) -> list[TableInfo]:
        with self._cursor(CATALOG_TIMEOUT_SECS) as cur:
            resolved = self._resolve_schema(cur, schema)
            cur.execute(
                "select c.relname::text, c.relkind::text, obj_description(c.oid, 'pg_class') "
                "from pg_class c "
                "join pg_namespace n on n.oid = c.relnamespace "
                f"where n.nspname = %s and {_LISTED_RELKIND_SQL} "
                "  and has_table_privilege(c.oid, 'SELECT') "
                "order by c.relname",
                (resolved,),
            )
            return [
                TableInfo(name=name, kind=_table_kind(relkind), comment=comment)
                for name, relkind, comment in cur.fetchall()
            ]

    @wrap_driver_errors(psycopg.Error)
    def table_counts(self, schema: str | None) -> list[tuple[str, int]]:
        with self._cursor(CATALOG_TIMEOUT_SECS) as cur:
            resolved = self._resolve_schema(cur, schema)
            cur.execute(
                f"select c.relname::text, {_APPROX_ROWS_SQL} "
                "from pg_class c "
                "join pg_namespace n on n.oid = c.relnamespace "
                f"where n.nspname = %s and {_LISTED_RELKIND_SQL} "
                "  and has_table_privilege(c.oid, 'SELECT') "
                "order by c.relname",
                (resolved,),
            )
            return list(cur.fetchall())

    @wrap_driver_errors(psycopg.Error)
    def query_table(self, schema: str | None, table: str, opts: QueryOpts) -> TableData:
        with self._cursor(opts.timeout_secs, lenient_text=True) as cur:
            resolved_schema = self._resolve_schema(cur, schema)
            oid = self._readable_table_oid(cur, resolved_schema, table)

            # The join route's lookup, so both routes report the same columns; its
            # names are the live catalog's, so they also serve as the allow-list.
            meta = self._table_meta(cur, resolved_schema, table, oid)
            columns = [c.column_info() for c in meta.columns]
            plan = plan_table(meta, opts)
            # The statement is built from catalog names and generated aliases
            # only; every value is a bound parameter.
            body, filter_values = build_select(plan, _JOIN_DIALECT)
            with _select_errors(table, opts.sort, bool(filter_values)):
                cur.execute(f"select {body}", (*filter_values, opts.limit, opts.offset))
            pg_rows = cur.fetchall()
            rows = [
                {
                    col.name: (None if value is None else str(value))
                    for col, value in zip(columns, row, strict=True)
                }
                for row in pg_rows
            ]

            cur.execute(
                f"select {_APPROX_ROWS_SQL} from pg_class c "
                "join pg_namespace n on n.oid = c.relnamespace "
                "where n.nspname = %s and c.relname = %s",
                (resolved_schema, table),
            )
            total_approx = one_row(cur)[0]

            return TableData(columns=columns, rows=rows, total_approx=total_approx)

    def _table_meta(self, cur: psycopg.Cursor, schema: str, table: str, oid: int) -> TableMeta:
        """Column metadata of a table already cleared by `_readable_table_oid`, which supplies `oid`."""
        readable = _readable_columns(cur, oid)
        pk_columns, fk_columns = self._key_metadata(cur, schema, oid)
        columns = [
            ColMeta(
                name=c.name,
                type_name=c.type_name,
                column_class=column_class(c.type.data_type, c.type.base.schema, c.type.base.name, c.type.is_enum),
                compare=column_compare(
                    c.type.data_type, c.type.base.schema, c.type.base.name, c.type.compares_in_own_type()
                ),
                key=column_key(c.name, pk_columns, fk_columns),
                references=fk_columns.get(c.name),
                collation=c.collation,
                comment=c.comment,
            )
            for c in readable
        ]
        return TableMeta(
            schema=schema,
            name=table,
            columns=columns,
            order_keys=tie_break_keys(columns, self._unique_keys(cur, oid)),
        )

    def _unique_keys(self, cur: psycopg.Cursor, oid: int) -> list[UniqueKey]:
        """The primary key and every unique index that can break ties."""
        cur.execute(_UNIQUE_KEY_PARTS_SQL, (oid,))
        return group_unique_keys(
            (
                index,
                primary,
                column,
                key_part_usable(primary, partial, column is not None, not_null, own_collation),
            )
            for index, primary, partial, column, not_null, own_collation in cur.fetchall()
        )

    def _plan_join(
        self, cur: psycopg.Cursor, listed: list[str], resolved_schema: str, spec: JoinSpec, opts: JoinOpts
    ) -> JoinPlan:
        """Resolves every table of `spec` on `cur`, then plans the join
        (`spec/protocol.md` §5.11.5)."""
        refs = spec.table_refs()
        schemas = table_schemas(refs, resolved_schema, listed)
        metas: dict[tuple[str, str], TableMeta] = {}
        tables = []
        for key in zip(schemas, (name for _, name in refs), strict=True):
            if key not in metas:
                try:
                    oid = self._readable_table_oid(cur, *key)
                    metas[key] = self._table_meta(cur, *key, oid)
                except NotAllowed as e:
                    raise unknown_join_table(e, key[1]) from None
            tables.append(metas[key])
        return plan_join(spec, tables, opts)

    @wrap_driver_errors(psycopg.Error)
    def count_table(self, schema: str | None, table: str, opts: CountOpts) -> int:
        with self._cursor(opts.timeout_secs, lenient_text=True) as cur:
            resolved_schema = self._resolve_schema(cur, schema)
            oid = self._readable_table_oid(cur, resolved_schema, table)
            meta = self._table_meta(cur, resolved_schema, table, oid)
            where_clause, values = table_where_clause(opts.filter or [], meta, _JOIN_DIALECT)
            # Identifiers are catalog-validated as in query_table; every value is a bound parameter.
            with _select_errors(table, None, bool(values)):
                cur.execute(
                    f"select count(*) from {_quote_ident(resolved_schema)}.{_quote_ident(table)}{where_clause}",
                    values,
                )
            return int(one_row(cur)[0])

    @wrap_driver_errors(psycopg.Error)
    def count_join(self, schema: str | None, spec: JoinSpec, opts: CountOpts) -> int:
        with self._cursor(opts.timeout_secs, lenient_text=True) as cur:
            listed = self._list_schemas(cur)
            resolved_schema = self._resolve_schema_among(cur, listed, schema)
            join_opts = JoinOpts.for_count(opts.timeout_secs, opts.filter)
            plan = self._plan_join(cur, listed, resolved_schema, spec, join_opts)
            # Built from catalog names and generated aliases only.
            body, values = build_count(plan, _JOIN_DIALECT)
            with _select_errors(spec.table, None, bool(values)):
                cur.execute(f"select {body}", values)
            return int(one_row(cur)[0])

    @wrap_driver_errors(psycopg.Error)
    def value_counts(self, schema: str | None, table: str, opts: ValueCountsOpts) -> ValueCounts:
        with self._cursor(opts.timeout_secs, lenient_text=True) as cur:
            resolved_schema = self._resolve_schema(cur, schema)
            oid = self._readable_table_oid(cur, resolved_schema, table)
            meta = self._table_meta(cur, resolved_schema, table, oid)
            # Identifiers are catalog-validated as in query_table; every value is a bound parameter.
            from_ = f"{_quote_ident(resolved_schema)}.{_quote_ident(table)}"
            body, values = build_table_value_counts(meta, from_, opts.column, opts.filter or [], _JOIN_DIALECT)
            with _group_errors(opts.column), _select_errors(table, None, bool(values)):
                cur.execute(f"select {body}", values)
            return ValueCounts.from_rows(cur.fetchall(), lambda v: v)

    @wrap_driver_errors(psycopg.Error)
    def value_counts_join(
        self, schema: str | None, spec: JoinSpec, column_join: int, opts: ValueCountsOpts
    ) -> ValueCounts:
        with self._cursor(opts.timeout_secs, lenient_text=True) as cur:
            listed = self._list_schemas(cur)
            resolved_schema = self._resolve_schema_among(cur, listed, schema)
            join_opts = JoinOpts.for_count(opts.timeout_secs, opts.filter)
            plan = self._plan_join(cur, listed, resolved_schema, spec, join_opts)
            # Built from catalog names and generated aliases only.
            body, values = build_value_counts(plan, _JOIN_DIALECT, column_join, opts.column)
            with _group_errors(opts.column), _select_errors(spec.table, None, bool(values)):
                cur.execute(f"select {body}", values)
            return ValueCounts.from_rows(cur.fetchall(), lambda v: v)

    @wrap_driver_errors(psycopg.Error)
    def query_join(self, schema: str | None, spec: JoinSpec, opts: JoinOpts) -> JoinData:
        with self._cursor(opts.timeout_secs, lenient_text=True) as cur:
            listed = self._list_schemas(cur)
            resolved_schema = self._resolve_schema_among(cur, listed, schema)
            plan = self._plan_join(cur, listed, resolved_schema, spec, opts)

            # The statement is built from catalog names and generated
            # aliases only; every value is a bound parameter.
            body, values = build_select(plan, _JOIN_DIALECT)
            with _select_errors(spec.table, opts.sort, bool(values)):
                cur.execute(f"select {body}", (*values, opts.limit + 1, opts.offset))
            rows, has_more = plan.rows_from(cur.fetchall(), opts.limit, lambda v: None if v is None else str(v))
            return JoinData(columns=plan.column_infos(resolved_schema), rows=rows, has_more=has_more)

    @wrap_driver_errors(psycopg.Error)
    def common_values(self, schema: str | None, table: str, column: str) -> list[tuple[str, float]]:
        with self._cursor(CATALOG_TIMEOUT_SECS) as cur:
            resolved_schema = self._resolve_schema(cur, schema)
            oid = self._readable_table_oid(cur, resolved_schema, table)
            data_type = self._column_type(cur, oid, column)

            # most_common_vals is anyarray; ::text::text[] reads it
            # uniformly, and NULL (no ANALYZE stats yet) unnests to zero rows.
            # An inheritance parent reads only its inherited row
            # (docs/adapter-decisions.md, inheritance parents).
            cur.execute(
                "select t.val, t.freq "
                "from pg_stats, "
                "     lateral unnest(most_common_vals::text::text[], most_common_freqs) as t(val, freq) "
                "where schemaname = %s and tablename = %s and attname = %s "
                "  and inherited = exists (select 1 from pg_inherits where inhparent = %s) "
                "order by t.freq desc",
                (resolved_schema, table, column, oid),
            )
            rows = list(cur.fetchall())

        # boolean's array-literal text form is "t"/"f", not "true"/"false" —
        # normalize to match query_table's rendering.
        if data_type == "boolean":
            rows = [({"t": "true", "f": "false"}.get(val, val), freq) for val, freq in rows]
        return [(val, float(freq)) for val, freq in rows]

    @wrap_driver_errors(psycopg.Error)
    def referenced_by(self, schema: str | None, table: str) -> list[ReferencedBy]:
        with self._cursor(CATALOG_TIMEOUT_SECS) as cur:
            resolved_schema = self._resolve_schema(cur, schema)
            target_oid = self._readable_table_oid(cur, resolved_schema, table)

            # pg_catalog, not information_schema: the reverse (confrelid)
            # filter over the standard-SQL views runs 20-40x slower on a
            # large catalog (docs/adapter-decisions.md §5.9).
            # has_table_privilege is the per-referrer read gate and works
            # across schemas, so cross-schema referrers are reported and
            # gated without a separate allow-list pass. conparentid = 0
            # excludes a partitioned referrer's per-partition constraint
            # copies (Postgres clones the parent's FK onto each partition)
            # — without it, one logical FK fans out into one entry per
            # partition plus the parent. Only ordinary and partitioned tables
            # can hold a foreign key.
            cur.execute(
                "select rn.nspname, rc.relname, con.conname, fa.attname, ta.attname "
                "from pg_constraint con "
                "join pg_class rc on rc.oid = con.conrelid "
                "join pg_namespace rn on rn.oid = rc.relnamespace "
                "join lateral unnest(con.conkey, con.confkey) with ordinality "
                "     as k(from_attnum, to_attnum, n) on true "
                "join pg_attribute fa on fa.attrelid = con.conrelid and fa.attnum = k.from_attnum "
                "join pg_attribute ta on ta.attrelid = con.confrelid and ta.attnum = k.to_attnum "
                "where con.contype = 'f' "
                "  and con.conparentid = 0 "
                "  and con.confrelid = %s "
                "  and rc.relkind in ('r', 'p') "
                "  and has_table_privilege(con.conrelid, 'SELECT') "
                "  and has_schema_privilege(rc.relnamespace, 'USAGE') "
                "order by rn.nspname, rc.relname, con.conname, k.n",
                (target_oid,),
            )
            rows = list(cur.fetchall())

        return group_referenced_by(
            [
                ReferencedBy(
                    table=ref_table,
                    constraint=constraint,
                    columns=[ColumnPair(from_=from_col, to=to_col)],
                    schema=ref_schema if ref_schema != resolved_schema else None,
                )
                for ref_schema, ref_table, constraint, from_col, to_col in rows
            ]
        )

    @wrap_driver_errors(psycopg.Error)
    def structure(self, schema: str | None, table: str) -> Structure:
        with self._cursor(CATALOG_TIMEOUT_SECS) as cur:
            resolved_schema = self._resolve_schema(cur, schema)
            oid = self._readable_table_oid(cur, resolved_schema, table)
            out = Structure()

            # Key columns only (indnkeyatts): trailing indkey entries are
            # INCLUDE columns. An indkey entry of 0 is an expression with no
            # pg_attribute row, so the join is a left join and the entry
            # renders through pg_get_indexdef instead of vanishing.
            cur.execute(
                "select ic.relname::text, am.amname::text, ix.indisunique, "
                "       pg_get_expr(ix.indpred, ix.indrelid), "
                "       coalesce(a.attname::text, pg_get_indexdef(ix.indexrelid, k.n::int, true)) "
                "from pg_index ix "
                "join pg_class ic on ic.oid = ix.indexrelid "
                "join pg_am am on am.oid = ic.relam "
                "join lateral unnest(ix.indkey::int2[]) with ordinality as k(attnum, n) on true "
                "left join pg_attribute a on a.attrelid = ix.indrelid and a.attnum = k.attnum "
                "where ix.indrelid = %s and k.n <= ix.indnkeyatts "
                "order by ic.relname, k.n",
                (oid,),
            )
            indexes = [
                IndexInfo(name=name, columns=[column], unique=unique, method=method, predicate=predicate)
                for name, method, unique, predicate, column in cur.fetchall()
            ]
            out.indexes = merge_runs(indexes, same_name, concat_columns)

            # PK and UNIQUE need only conkey.
            cur.execute(
                "select con.contype::text, con.conname::text, a.attname::text "
                "from pg_constraint con "
                "join lateral unnest(con.conkey) with ordinality as k(attnum, n) on true "
                "join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum "
                "where con.conrelid = %s and con.contype in ('p', 'u') "
                "order by con.contype desc, con.conname, k.n",
                (oid,),
            )
            for kind, name, column in cur.fetchall():
                if kind == "p":
                    if out.constraints.primary_key is None:
                        out.constraints.primary_key = ConstraintPk(name=name, columns=[])
                    out.constraints.primary_key.columns.append(column)
                else:
                    out.constraints.unique.append(ConstraintUnique(name=name, columns=[column]))
            out.constraints.unique = merge_runs(out.constraints.unique, same_name, concat_columns)

            # FK pairs conkey with confkey; the referenced table is confrelid.
            cur.execute(
                "select con.conname::text, rn.nspname::text, rc.relname::text, "
                "       fa.attname::text, ta.attname::text, "
                "       con.confdeltype::text, con.confupdtype::text "
                "from pg_constraint con "
                "join pg_class rc on rc.oid = con.confrelid "
                "join pg_namespace rn on rn.oid = rc.relnamespace "
                "join lateral unnest(con.conkey, con.confkey) with ordinality "
                "     as k(from_attnum, to_attnum, n) on true "
                "join pg_attribute fa on fa.attrelid = con.conrelid and fa.attnum = k.from_attnum "
                "join pg_attribute ta on ta.attrelid = con.confrelid and ta.attnum = k.to_attnum "
                "where con.conrelid = %s and con.contype = 'f' "
                "and not exists (select 1 from pg_constraint par "
                "where par.oid = con.conparentid and par.conrelid = con.conrelid) "
                "order by con.conname, k.n",
                (oid,),
            )
            fks = [
                ConstraintFk(
                    name=name,
                    table=ref_table,
                    schema=ref_schema if ref_schema != resolved_schema else None,
                    columns=[ColumnPair(from_=from_col, to=to_col)],
                    on_delete=_FK_ACTIONS.get(del_code, "NO ACTION"),
                    on_update=_FK_ACTIONS.get(upd_code, "NO ACTION"),
                )
                for name, ref_schema, ref_table, from_col, to_col, del_code, upd_code in cur.fetchall()
            ]
            out.constraints.foreign_keys = merge_runs(fks, same_name, concat_columns)

            cur.execute(
                "select con.conname::text, pg_get_expr(con.conbin, con.conrelid) "
                "from pg_constraint con "
                "where con.conrelid = %s and con.contype = 'c' "
                "order by con.conname",
                (oid,),
            )
            out.constraints.check = [ConstraintCheck(name=n, expression=d) for n, d in cur.fetchall()]
        return out


# Maps pg_constraint.confdeltype/confupdtype to the vocabulary of spec/protocol.md §5.10.
_FK_ACTIONS = {"c": "CASCADE", "r": "RESTRICT", "n": "SET NULL", "d": "SET DEFAULT", "a": "NO ACTION"}
