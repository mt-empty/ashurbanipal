"""Postgres DbSource implementation (`spec/protocol.md` §5)."""

from __future__ import annotations

import contextlib
from collections.abc import Iterator
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import psycopg
from psycopg.abc import Buffer
from psycopg.rows import class_row
from psycopg.types.string import TextLoader

if TYPE_CHECKING:
    from psycopg_pool import ConnectionPool

from ..filter import PathStep, ValueForm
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
    ColumnPair,
    ColumnRef,
    ConstraintCheck,
    ConstraintFk,
    ConstraintPk,
    Constraints,
    ConstraintUnique,
    CountOpts,
    DbSource,
    Engine,
    FilterParseError,
    ForeignKey,
    ForeignKeyTarget,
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
    group_foreign_key_rows,
    merge_runs,
    one_row,
    other_schema,
    pick_schema,
    quote_ident,
    same_name,
    wrap_driver_errors,
)


class _LenientTextLoader(TextLoader):
    """Text with U+FFFD for bytes that are not valid (`spec/protocol.md` §5.4.3), where psycopg raises."""

    def load(self, data: Buffer) -> bytes | str:
        try:
            return super().load(data)
        except UnicodeDecodeError:
            return bytes(data).decode("utf-8", errors="replace")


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


def _value_counts(group: str, text_tie: str | None, _sort_tie: str | None, value: str, from_where: str) -> str:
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
_READABLE_COLUMNS_SQL = """select a.attname::text as name,
       x.typtype::text as base_kind, x.typname::text as base_name, nx.nspname::text as base_schema,
       x.typelem <> 0 and x.typlen = -1 as is_array,
       format_type(x.oid, null) as sql_name,
       e.typtype::text as element_kind, e.typname::text as element_name,
       ne.nspname::text as element_schema,
       exists (select 1 from pg_opclass oc
               join pg_am am on am.oid = oc.opcmethod
               where am.amname = 'btree' and oc.opcdefault and oc.opcintype = e.oid)
         or exists (select 1 from pg_cast k
                    join pg_opclass oc on oc.opcintype = k.casttarget and oc.opcdefault
                    join pg_am am on am.oid = oc.opcmethod and am.amname = 'btree'
                    where k.castsource = e.oid and k.castmethod = 'b'
                      and k.castcontext = 'i') as element_ordered,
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
    # implicitly binary-coercible to.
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


@dataclass(frozen=True)
class _ColumnRow:
    """One row of `_READABLE_COLUMNS_SQL`."""

    name: str
    base_kind: str
    base_name: str
    base_schema: str
    is_array: bool
    sql_name: str
    element_kind: str
    element_name: str
    element_schema: str
    element_ordered: bool
    usable: bool
    type_name: str
    comment: str | None
    collation: str | None


def _readable_columns(cur: psycopg.Cursor, oid: int) -> list[_PgColumn]:
    return [
        _PgColumn(
            name=r.name,
            type=PgColumnType(
                base=PgType(r.base_kind, r.base_name, r.base_schema),
                is_array=r.is_array,
                sql_name=r.sql_name,
                element=PgType(r.element_kind, r.element_name, r.element_schema),
                element_ordered=r.element_ordered,
                usable=r.usable,
            ),
            type_name=r.type_name,
            comment=r.comment,
            collation=r.collation,
        )
        for r in _fetch_as(cur, _ColumnRow, _READABLE_COLUMNS_SQL, (oid,))
    ]


def key_part_usable(primary: bool, partial: bool, is_column: bool, not_null: bool, own_collation: bool) -> bool:
    """Whether a key column can break ties: a plain column of an index that is
    not partial, and for a unique index other than the primary key, NOT NULL
    and in its column's own collation, so the key is unique under the order by."""
    return is_column and not partial and (primary or (not_null and own_collation))


# Expands a key aliased con (a pg_constraint row) into one row per column pair:
# referencing table rc in schema rn, its column fa, and the referenced column ta.
_FOREIGN_KEY_PAIRS_SQL = """join pg_class rc on rc.oid = con.conrelid
join pg_namespace rn on rn.oid = rc.relnamespace
join lateral unnest(con.conkey, con.confkey) with ordinality as k(from_attnum, to_attnum, n) on true
join pg_attribute fa on fa.attrelid = con.conrelid and fa.attnum = k.from_attnum
join pg_attribute ta on ta.attrelid = con.confrelid and ta.attnum = k.to_attnum"""

# Each foreign key of a table the role can read, once: conparentid = 0 leaves
# out the copy Postgres makes for every partition.
_VISIBLE_FOREIGN_KEY_SQL = """con.contype = 'f' and con.conparentid = 0 and rc.relkind in ('r', 'p')
  and has_table_privilege(rc.oid, 'SELECT') and has_schema_privilege(rc.relnamespace, 'USAGE')"""

# Each primary key, unique, foreign key and check constraint of the table %s:
# one row per key column, paired with the referenced column for a foreign key,
# and one row for a check. pg_constraint has no privilege filter, so a role
# that doesn't own the table still sees its keys.
_CONSTRAINT_ROWS_SQL = """select con.contype::text as kind, con.conname::text as name, a.attname::text as column,
       rn.nspname::text as ref_schema, rc.relname::text as ref_table,
       rc.relkind::text as ref_kind, ra.attname::text as ref_column,
       coalesce(has_schema_privilege(rc.relnamespace, 'USAGE')
                and has_table_privilege(rc.oid, 'SELECT'), false) as ref_readable,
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
where con.conrelid = %s and con.contype in ('p', 'u', 'f', 'c')
order by con.contype, con.conname, k.n"""


@dataclass(frozen=True)
class ConstraintRow:
    """One row of `_CONSTRAINT_ROWS_SQL`."""

    kind: str  # pg_constraint.contype: p, u, f or c
    name: str
    column: str | None  # the key column; None for a check
    # A foreign key's referenced schema, table, relkind and column.
    ref_schema: str | None = None
    ref_table: str | None = None
    ref_kind: str | None = None
    ref_column: str | None = None
    # The role has USAGE on the referenced schema and SELECT on its table.
    ref_readable: bool = False
    # A copy Postgres makes on this table for each partition of a referenced
    # partitioned table; the constraint it copies is on this table too.
    partition_copy: bool = False
    on_delete: str = " "
    on_update: str = " "
    check_expression: str | None = None


# Each key column of every index of the table %s, INCLUDE columns left out.
# An expression part has no attname, so its text comes from pg_get_indexdef.
# pg_index has no privilege filter, unlike information_schema, so a role with
# only SELECT still sees the keys.
_INDEX_PARTS_SQL = """select ic.relname::text as index, am.amname::text as method, ix.indisunique as unique,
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
where ix.indrelid = %s and k.n <= ix.indnkeyatts
order by ic.relname, k.n"""


@dataclass(frozen=True)
class IndexPart:
    """One row of `_INDEX_PARTS_SQL`."""

    index: str
    method: str = "btree"
    unique: bool = True
    primary: bool = False
    valid: bool = True
    predicate: str | None = None
    column: str | None = None
    expression: str | None = None
    not_null: bool = True
    own_collation: bool = True  # the index compares this column in the column's own collation


def _fetch_as[T](cur: psycopg.Cursor, cls: type[T], query: str, params: tuple[object, ...]) -> list[T]:
    """Runs `query` and builds one `cls` per row from its column names, so a
    reordered or misspelled column fails instead of filling the wrong field."""
    cur.execute(query, params)
    make = class_row(cls)(cur)
    return [make(values) for values in cur.fetchall()]


@dataclass(frozen=True)
class _KeyFacts:
    """A table's constraints and indexes, read once for every route that needs its keys."""

    constraints: list[ConstraintRow]
    indexes: list[IndexPart]


def _key_facts(cur: psycopg.Cursor, oid: int) -> _KeyFacts:
    return _KeyFacts(
        constraints=_fetch_as(cur, ConstraintRow, _CONSTRAINT_ROWS_SQL, (oid,)),
        indexes=_fetch_as(cur, IndexPart, _INDEX_PARTS_SQL, (oid,)),
    )


def structure_indexes(parts: list[IndexPart]) -> list[IndexInfo]:
    """The /api/tables/structure indexes: every index, valid or not."""
    indexes = [
        IndexInfo(
            name=p.index,
            columns=[p.column if p.column is not None else p.expression or ""],
            unique=p.unique,
            method=p.method,
            predicate=p.predicate,
        )
        for p in parts
    ]
    return merge_runs(indexes, same_name, concat_columns)


def _foreign_keys(rows: list[ConstraintRow], schema: str) -> list[tuple[ConstraintFk, ConstraintRow]]:
    """A foreign key's rows grouped into one constraint each, with its first
    row, partition copies left out. `schema` is the table's own, which a
    reference omits."""
    out: list[tuple[ConstraintFk, ConstraintRow]] = []
    for r in rows:
        if r.kind != "f" or r.partition_copy:
            continue
        pair = ColumnPair(from_=r.column or "", to=r.ref_column or "")
        if out and out[-1][0].name == r.name:
            out[-1][0].columns.append(pair)
            continue
        fk = ConstraintFk(
            name=r.name,
            table=r.ref_table or "",
            schema=r.ref_schema if r.ref_schema != schema else None,
            columns=[pair],
            on_delete=_FK_ACTIONS.get(r.on_delete, "NO ACTION"),
            on_update=_FK_ACTIONS.get(r.on_update, "NO ACTION"),
        )
        out.append((fk, r))
    return out


def structure_constraints(rows: list[ConstraintRow], schema: str) -> Constraints:
    """The /api/tables/structure constraints, as declared: an inheritance
    parent's primary key included."""
    out = Constraints()
    for r in rows:
        if r.kind == "p":
            if out.primary_key is None:
                out.primary_key = ConstraintPk(name=r.name, columns=[])
            out.primary_key.columns.append(r.column or "")
        elif r.kind == "u":
            out.unique.append(ConstraintUnique(name=r.name, columns=[r.column or ""]))
        elif r.kind == "c":
            out.check.append(ConstraintCheck(name=r.name, expression=r.check_expression))
    out.unique = merge_runs(out.unique, same_name, concat_columns)
    out.foreign_keys = [fk for fk, _ in _foreign_keys(rows, schema)]
    return out


def key_columns(
    rows: list[ConstraintRow], schema: str, unkeyed_parent: bool
) -> tuple[set[str], dict[str, ColumnRef]]:
    """The grid's key markers (spec/protocol.md §5.4.1): the primary key's
    columns, and each single-column foreign key to a table the role can open.
    Composite foreign keys are left out."""
    pk_columns: set[str] = set()
    if not unkeyed_parent:
        pk_columns = {r.column for r in rows if r.kind == "p" and r.column is not None}
    fk_columns: dict[str, ColumnRef] = {}
    for fk, row in _foreign_keys(rows, schema):
        linkable = row.ref_kind in ("r", "p") and row.ref_readable
        if len(fk.columns) != 1 or not linkable:
            continue
        pair = fk.columns[0]
        fk_columns[pair.from_] = ColumnRef(table=fk.table, column=pair.to, schema=fk.schema)
    return pk_columns, fk_columns


def unique_keys(parts: list[IndexPart], unkeyed_parent: bool) -> list[UniqueKey]:
    """The primary key and every valid unique index that can break ties."""
    if unkeyed_parent:
        return []
    return group_unique_keys(
        (
            p.index,
            p.primary,
            p.column,
            key_part_usable(p.primary, p.predicate is not None, p.column is not None, p.not_null, p.own_collation),
        )
        for p in parts
        if p.unique and p.valid
    )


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
    if not typed:
        return None
    forms: dict[str, ValueForm] = {"boolean": "boolean", "bytea": "hex"}
    return TypedCompare(forms.get(data_type), f"{_quote_ident(udt_schema)}.{_quote_ident(udt_name)}")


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


@dataclass(frozen=True)
class _PgTable:
    """A table `_readable_table` cleared. An unkeyed parent is an inheritance
    parent that is not partitioned: Postgres doesn't enforce its keys across its
    children, so they can't break ties or mark a key
    (docs/adapter-decisions.md, inheritance parents)."""

    oid: int
    unkeyed_parent: bool


class PgSource(DbSource):
    engine: Engine = "postgres"

    def __init__(self, pool: ConnectionPool[Any]):
        """Browses the database `pool` connects to, with that role's privileges."""
        self._pool = pool

    @contextlib.contextmanager
    def _cursor(self, timeout_secs: float, *, lenient_text: bool = False) -> Iterator[psycopg.Cursor]:
        """One read-only transaction whose statements are bounded by `timeout_secs`
        (`spec/protocol.md` §6). Its settings are transaction-local and its text
        loader cursor-local, so a pooled connection goes back unchanged."""
        with self._pool.connection() as conn, conn.transaction(), conn.cursor() as cur:
            if lenient_text:
                cur.adapters.register_loader("text", _LenientTextLoader)
            # Typed filters read values in ISO form, and a cell's text must be one.
            cur.execute(
                "select set_config('transaction_read_only', 'on', true), "
                "set_config('statement_timeout', %s, true), set_config('datestyle', 'ISO', true)",
                [f"{int(timeout_secs)}s"],
            )
            yield cur

    def _list_schemas(self, cur: psycopg.Cursor) -> list[str]:
        cur.execute(
            "select nspname from pg_namespace "
            "where nspname not in ('pg_catalog', 'information_schema') "
            "and nspname not like 'pg_toast%%' "
            "and nspname not like 'pg_temp\\_%%' escape '\\' "
            "and has_schema_privilege(oid, 'USAGE') "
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
        return self._readable_table(cur, schema, table).oid

    def _readable_table(self, cur: psycopg.Cursor, schema: str, table: str) -> _PgTable:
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
            "select c.oid, exists (select 1 from pg_inherits inh "
            "                      join pg_class parent on parent.oid = inh.inhparent "
            "                      where inh.inhparent = c.oid and parent.relkind <> 'p') "
            "from pg_class c "
            "join pg_namespace n on n.oid = c.relnamespace "
            f"where n.nspname = %s and c.relname = %s and {_LISTED_RELKIND_SQL} "
            "  and has_table_privilege(c.oid, 'SELECT')",
            (schema, table),
        )
        row = cur.fetchone()
        if row is None:
            raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.TABLE)
        return _PgTable(oid=row[0], unkeyed_parent=row[1])

    def _column_type(self, cur: psycopg.Cursor, oid: int, column: str) -> str:
        """The data_type of `column`, which must exactly match a readable column of the table `oid`."""
        for col in _readable_columns(cur, oid):
            if col.name == column:
                return col.type.data_type
        raise NotAllowed(f"column {column!r}", kind=NotAllowedKind.COLUMN)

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
            found = self._readable_table(cur, resolved_schema, table)

            # The join route's lookup, so both routes report the same columns; its
            # names are the live catalog's, so they also serve as the allow-list.
            meta = self._table_meta(cur, resolved_schema, table, found)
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

    def _table_meta(self, cur: psycopg.Cursor, schema: str, table: str, found: _PgTable) -> TableMeta:
        """Column metadata of a table already cleared by `_readable_table`."""
        readable = _readable_columns(cur, found.oid)
        keys = _key_facts(cur, found.oid)
        pk_columns, fk_columns = key_columns(keys.constraints, schema, found.unkeyed_parent)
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
            order_keys=tie_break_keys(columns, unique_keys(keys.indexes, found.unkeyed_parent)),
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
                    found = self._readable_table(cur, *key)
                    metas[key] = self._table_meta(cur, *key, found)
                except NotAllowed as e:
                    raise unknown_join_table(e, key[1]) from None
            tables.append(metas[key])
        return plan_join(spec, tables, opts)

    @wrap_driver_errors(psycopg.Error)
    def count_table(self, schema: str | None, table: str, opts: CountOpts) -> int:
        with self._cursor(opts.timeout_secs, lenient_text=True) as cur:
            resolved_schema = self._resolve_schema(cur, schema)
            found = self._readable_table(cur, resolved_schema, table)
            meta = self._table_meta(cur, resolved_schema, table, found)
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
            found = self._readable_table(cur, resolved_schema, table)
            meta = self._table_meta(cur, resolved_schema, table, found)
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
            # gated without a separate allow-list pass.
            cur.execute(
                "select rn.nspname, rc.relname, con.conname, fa.attname, ta.attname "
                f"from pg_constraint con {_FOREIGN_KEY_PAIRS_SQL} "
                f"where con.confrelid = %s and {_VISIBLE_FOREIGN_KEY_SQL} "
                "order by rn.nspname, rc.relname, con.conname, k.n",
                (target_oid,),
            )
            rows = list(cur.fetchall())

        return group_foreign_key_rows(
            [
                ReferencedBy(
                    table=ref_table,
                    constraint=constraint,
                    columns=[ColumnPair(from_=from_col, to=to_col)],
                    schema=other_schema(ref_schema, resolved_schema),
                )
                for ref_schema, ref_table, constraint, from_col, to_col in rows
            ]
        )

    @wrap_driver_errors(psycopg.Error)
    def foreign_keys(self, schema: str | None) -> list[ForeignKey]:
        with self._cursor(CATALOG_TIMEOUT_SECS) as cur:
            resolved_schema = self._resolve_schema(cur, schema)
            # Both ends pass list_tables' read gate, so the diagram never
            # shows a table the role can't open. schema_keys comes first:
            # filtering on the schema name after the joins checks privileges
            # on every table in the database.
            cur.execute(
                "with schema_keys as ("
                " select c.oid from pg_constraint c"
                " join pg_class r on r.oid = c.conrelid"
                " join pg_namespace n on n.oid = r.relnamespace"
                " where n.nspname = %s and c.contype = 'f'"
                " union"
                " select c.oid from pg_constraint c"
                " join pg_class r on r.oid = c.confrelid"
                " join pg_namespace n on n.oid = r.relnamespace"
                " where n.nspname = %s and c.contype = 'f') "
                "select rn.nspname, rc.relname, con.conname, tn.nspname, tc.relname, fa.attname, ta.attname "
                "from schema_keys join pg_constraint con on con.oid = schema_keys.oid "
                f"{_FOREIGN_KEY_PAIRS_SQL} "
                "join pg_class tc on tc.oid = con.confrelid "
                "join pg_namespace tn on tn.oid = tc.relnamespace "
                f"where {_VISIBLE_FOREIGN_KEY_SQL} "
                "  and has_table_privilege(tc.oid, 'SELECT') and has_schema_privilege(tc.relnamespace, 'USAGE') "
                "order by rn.nspname, rc.relname, con.conname, k.n",
                (resolved_schema, resolved_schema),
            )
            rows = list(cur.fetchall())

        return group_foreign_key_rows(
            [
                ForeignKey(
                    table=from_table,
                    schema=other_schema(from_schema, resolved_schema),
                    constraint=constraint,
                    references=ForeignKeyTarget(to_table, other_schema(to_schema, resolved_schema)),
                    columns=[ColumnPair(from_=from_col, to=to_col)],
                )
                for from_schema, from_table, constraint, to_schema, to_table, from_col, to_col in rows
            ]
        )

    @wrap_driver_errors(psycopg.Error)
    def structure(self, schema: str | None, table: str) -> Structure:
        with self._cursor(CATALOG_TIMEOUT_SECS) as cur:
            resolved_schema = self._resolve_schema(cur, schema)
            oid = self._readable_table_oid(cur, resolved_schema, table)
            keys = _key_facts(cur, oid)
        out = Structure()
        out.indexes = structure_indexes(keys.indexes)
        out.constraints = structure_constraints(keys.constraints, resolved_schema)
        return out


# Maps pg_constraint.confdeltype/confupdtype to the vocabulary of spec/protocol.md §5.10.
_FK_ACTIONS = {"c": "CASCADE", "r": "RESTRICT", "n": "SET NULL", "d": "SET DEFAULT", "a": "NO ACTION"}
