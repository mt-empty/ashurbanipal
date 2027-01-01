"""Postgres DbSource implementation (`spec/protocol.md` §5)."""

from __future__ import annotations

import contextlib
import dataclasses
import itertools
import re
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import psycopg
from psycopg.abc import Buffer
from psycopg.rows import class_row
from psycopg.types.string import TextLoader

if TYPE_CHECKING:
    from psycopg_pool import ConnectionPool

from ..filter import FilterLiteral, Number, PathStep, literal_text
from ..join import (
    VALUE_COUNTS_LIMIT,
    Bind,
    BoundValue,
    ColMeta,
    ColumnClass,
    Compared,
    Dialect,
    JoinData,
    JoinOpts,
    JoinPlan,
    JoinSpec,
    TableMeta,
    UniqueKey,
    build_count,
    build_select,
    build_table_value_counts,
    build_value_counts,
    group_unique_keys,
    plan_join,
    plan_table,
    primary_key_is_partial,
    table_schemas,
    table_where_clause,
    tie_break_keys,
    unknown_join_table,
)
from . import (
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
    ForeignKey,
    ForeignKeyTarget,
    IndexInfo,
    NotAllowed,
    NotAllowedKind,
    QueryFailed,
    QueryOpts,
    ReferencedBy,
    RowCount,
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
    not_readable,
    one_row,
    other_schema,
    pick_schema,
    query_refusal,
    quote_ident,
    same_name,
    unencodable,
    wrap_driver_errors,
)


class _LenientTextLoader(TextLoader):
    """Text with U+FFFD for bytes that are not valid (`spec/protocol.md` §5.4.3), where psycopg raises."""

    def load(self, data: Buffer) -> bytes | str:
        try:
            return super().load(data)
        except UnicodeDecodeError:
            return str(data, self._encoding, errors="replace")


def _value(col: ColMeta, value: FilterLiteral, bind: Bind) -> str:
    """Casts the value to the column's own type, but a number in an integer or
    numeric column to one that holds it exactly: `int_col > 1.5` runs, and int8
    still serves the column's index."""
    target = col.cast
    if isinstance(value, Number) and col.column_class == ColumnClass.NUMBER:
        target = "numeric" if value.int64() is None else "int8"
    return f"{bind(literal_text(value))}::{target}"


def _json_arrows(expr: str, path: tuple[PathStep, ...], last: str, bind: Bind) -> str:
    """`(col -> %s::text -> %s::int ->> %s::text)`: one bind per step; the
    cast picks the key or index form of the operator, on json and jsonb alike."""
    parts = [
        f" {last if i == len(path) - 1 else '->'} {bind(str(s))}::{'int' if isinstance(s, int) else 'text'}"
        for i, s in enumerate(path)
    ]
    return f"({expr}{''.join(parts)})"


def _json_value(expr: str, path: tuple[PathStep, ...], bind: Bind) -> tuple[str, str]:
    """The value found is read as jsonb, since json has no comparison."""
    return f"nullif({_json_arrows(expr, path, '->', bind)}::jsonb, 'null'::jsonb)", ""


def _json_literal(value: FilterLiteral, bind: Bind) -> str:
    """In a subselect, so Postgres converts the value once: to_jsonb is only
    stable, and would run for every row."""
    target = "boolean" if isinstance(value, bool) else "numeric"
    return f"(select to_jsonb({bind(literal_text(value))}::{target}))"


def _refuses_clause(exc: psycopg.Error, sql: str, clause: str) -> bool:
    """Whether Postgres refused the first term of `clause` for want of an
    operator. A comparison the type lacks has the same SQLSTATE, so the error's
    position in the statement tells them apart."""
    position = exc.diag.statement_position
    if exc.sqlstate != "42883" or position is None:
        return False
    # 1-based, in characters of the text psycopg sent: `$1` for `%s`, and `%` for `%%`.
    numbers = itertools.count(1)
    sent = re.sub("%[s%]", lambda m: "%" if m[0] == "%%" else f"${next(numbers)}", sql)
    return sent[: int(position) - 1].endswith(clause)


# By SQLSTATE class: connection, transaction rollback, resources, operator
# intervention (a shutdown) and system errors.
_TROUBLE_CLASSES = ("08", "40", "53", "57", "58")
# A lock not available, or damaged data or a damaged index.
_TROUBLE_SQLSTATES = frozenset({"55P03", "XX001", "XX002"})


def server_trouble(sqlstate: str) -> bool:
    """Whether the server failed for a reason no request causes."""
    return sqlstate.startswith(_TROUBLE_CLASSES) or sqlstate in _TROUBLE_SQLSTATES


def _read(
    cur: psycopg.Cursor,
    sql: str,
    params: Sequence[BoundValue],
    compares: bool,
    *,
    sort: str | None = None,
    group: str | None = None,
) -> list[tuple[Any, ...]]:
    """Runs the query that reads rows, a count or value counts, and names its
    failure (`spec/protocol.md` §2); any other error propagates."""
    try:
        cur.execute(sql, params)
        return cur.fetchall()
    except (psycopg.errors.InsufficientPrivilege, psycopg.errors.ObjectNotInPrerequisiteState) as exc:
        raise not_readable(exc) from exc
    except UnicodeEncodeError as exc:
        raise unencodable(exc) from exc
    except psycopg.Error as exc:
        if sort is not None and _refuses_clause(exc, sql, "order by "):
            raise Unsortable(sort) from exc
        if group is not None and _refuses_clause(exc, sql, "group by "):
            raise Ungroupable(group) from exc
        if not compares:
            raise
        if exc.sqlstate is None and isinstance(exc, psycopg.DataError):
            # A value psycopg won't send, such as text with a NUL byte.
            raise QueryFailed(str(exc)) from exc
        if (refusal := query_refusal(exc, server_trouble(exc.sqlstate or ""))) is not None:
            raise refusal from exc
        raise


def _quote_ident(ident: str) -> str:
    # psycopg reads `%` anywhere in a query that has parameters, quoted names included.
    return quote_ident(ident).replace("%", "%%")


def _value_counts(group: str, tie: str | None, value: str, from_where: str) -> str:
    # collate "C" makes a text tie byte order, whatever the column's collation.
    tie = group if tie is None else f'{tie} collate "C"'
    return (
        f"{value} as v, n, group_count, total from (select {group} as k, {tie} as t, "
        f"count(*) as n, count(*) over () as group_count, (sum(count(*)) over ())::int8 as total "
        f"{from_where} group by {group} order by count(*) desc, {tie} nulls last limit {VALUE_COUNTS_LIMIT}) g "
        f"order by n desc, t nulls last"
    )


_JOIN_DIALECT = Dialect(
    quote=_quote_ident,
    render=lambda expr, _render: f"{expr}::text",
    value=_value,
    placeholder="%s",
    reports_collations=True,
    ilike="native",
    json_text=lambda expr, path, bind: _json_arrows(expr, path, "->>", bind),
    json_value=_json_value,
    json_literal=_json_literal,
    page="render-after-limit",
    value_counts=_value_counts,
)

# The relations GET /api/tables lists, and so the allow-list every route checks
# (spec/protocol.md §5.2): base, partitioned and foreign tables, views and
# materialized views, whether or not the role can read them.
_LISTED_RELKIND_SQL = "c.relkind in ('r', 'p', 'v', 'm', 'f')"


def _table_kind(relkind: str) -> TableKind:
    if relkind == "v":
        return TableKind.VIEW
    if relkind == "m":
        return TableKind.MATERIALIZED_VIEW
    return TableKind.TABLE


# Each column of the relation %s (an OID) the role can read, in table order, as a
# PgColumn. `x` is the column's type or a domain's base type, `e` an array's
# element type or `x`; docs/adapter-decisions/postgres.md §5.4.2 ("What has no
# comparison") explains type_fact, §5.4.1 the use of pg_attribute. Collation 100
# is the database's default.
_READABLE_COLUMNS_SQL = """with own(fact, typ) as (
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
where a.attrelid = %s and a.attnum > 0 and not a.attisdropped
  and has_column_privilege(c.oid, a.attnum, 'SELECT')
order by a.attnum"""


@dataclass(frozen=True)
class PgColumn:
    """One row of `_READABLE_COLUMNS_SQL`: a readable column and its type."""

    name: str
    # pg_type.typtype of the column's type, or of its domain's base type: `b`
    # base, `e` enum, `r` range, `m` multirange, `c` composite, `p` pseudo.
    base_kind: str
    base_name: str
    base_schema: str
    is_array: bool
    sql_name: str  # format_type(base, null): integer, timestamp with time zone
    element_kind: str  # base_kind, or the element type's when the type is an array
    element_ordered: bool  # the type, or its element type, has a default B-tree class
    has_equality: bool  # Postgres can compare two values of the type for equality
    has_like: bool  # the search path has a LIKE for the type that reads what the grid shows
    usable: bool  # the role may name the type in a cast: USAGE on it and its schema
    type_name: str  # format_type(type, typmod): character varying(255)
    comment: str | None
    collation: str | None

    @property
    def data_type(self) -> str:
        """`information_schema.columns.data_type`: `ARRAY`, a `pg_catalog`
        type's SQL name, or `USER-DEFINED`."""
        if self.is_array:
            return "ARRAY"
        return self.sql_name if self.base_schema == "pg_catalog" else "USER-DEFINED"

    @property
    def is_ordered(self) -> bool:
        """Whether ORDER BY accepts the type, an array's element type counting."""
        return self.element_kind in ("e", "r", "m") or (self.element_kind == "b" and self.element_ordered)

    def meta(self) -> ColMeta:
        """The column without its keys, which its type does not decide."""
        compared = Compared.ITSELF if self.has_equality else Compared.TEXT_FOR_EQUALITY
        return ColMeta(
            name=self.name,
            type_name=self.type_name,
            column_class=column_class(self.data_type, self.base_name, self.base_kind == "e"),
            compared=compared if self.usable else Compared.TEXT,
            native_like=self.usable and self.has_like,
            # A domain's base type, since a cast to the domain would run its checks.
            cast=f"{_quote_ident(self.base_schema)}.{_quote_ident(self.base_name)}",
            text_ties=not self.is_ordered,
            collation=self.collation,
            comment=self.comment,
        )


def _readable_columns(cur: psycopg.Cursor, schema: str, table: str, oid: int) -> list[PgColumn]:
    """Each readable column of the table `oid`. With none to return, a query on
    the table gets the database's own refusal; a table that really has no columns
    passes it."""
    columns = _fetch_as(cur, PgColumn, _READABLE_COLUMNS_SQL, (oid,))
    if not columns:
        _read(cur, f"select 1 from {_quote_ident(schema)}.{_quote_ident(table)} limit 1", (), compares=False)
    return columns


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

# Each foreign key of a table in a listed schema, once: conparentid = 0 leaves
# out the copy Postgres makes for every partition.
_VISIBLE_FOREIGN_KEY_SQL = """con.contype = 'f' and con.conparentid = 0 and rc.relkind in ('r', 'p')
  and has_schema_privilege(rc.relnamespace, 'USAGE')"""

# Each primary key, unique, foreign key and check constraint of the table %s:
# one row per key column, paired with the referenced column for a foreign key,
# and one row for a check. pg_constraint has no privilege filter, so a role
# that doesn't own the table still sees its keys.
_CONSTRAINT_ROWS_SQL = """select con.contype::text as kind, con.conname::text as name, a.attname::text as column,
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
    # The role has USAGE on the referenced schema, so §5.7 lists it.
    ref_schema_listed: bool = False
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
    columns, and each single-column foreign key to a table in a listed schema.
    Composite foreign keys are left out."""
    pk_columns: set[str] = set()
    if not unkeyed_parent:
        pk_columns = {r.column for r in rows if r.kind == "p" and r.column is not None}
    fk_columns: dict[str, ColumnRef] = {}
    for fk, row in _foreign_keys(rows, schema):
        linkable = row.ref_kind in ("r", "p") and row.ref_schema_listed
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


_CLASSES = {
    "smallint": ColumnClass.NUMBER,
    "integer": ColumnClass.NUMBER,
    "bigint": ColumnClass.NUMBER,
    "numeric": ColumnClass.NUMBER,
    "real": ColumnClass.FLOAT,
    "double precision": ColumnClass.FLOAT,
    "character varying": ColumnClass.TEXT,
    "character": ColumnClass.TEXT,
    "text": ColumnClass.TEXT,
    "uuid": ColumnClass.UUID,
    "boolean": ColumnClass.BOOLEAN,
    "date": ColumnClass.TEMPORAL,
    "timestamp without time zone": ColumnClass.TEMPORAL,
    "timestamp with time zone": ColumnClass.TEMPORAL,
    "time without time zone": ColumnClass.TIME,
    "time with time zone": ColumnClass.TIME,
    "bytea": ColumnClass.BINARY,
    "json": ColumnClass.JSON,
    "jsonb": ColumnClass.JSON,
    "ARRAY": ColumnClass.ARRAY,
}


def column_class(data_type: str, udt_name: str, is_enum: bool) -> ColumnClass:
    """The `spec/protocol.md` §5.4.1 class of a native type; `docs/adapter-decisions/postgres.md`
    §5.11 has the mapping."""
    if data_type == "USER-DEFINED":
        if is_enum:
            return ColumnClass.ENUM
        return ColumnClass.TEXT if udt_name == "citext" else ColumnClass.OTHER
    return _CLASSES.get(data_type, ColumnClass.OTHER)


@dataclass(frozen=True)
class _PgTable:
    """A table `_listed_table` found. An unkeyed parent is an inheritance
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
        loader cursor-local, so a pooled connection goes back unchanged. It ends
        with a rollback, since a commit would keep a row that a foreign table wrote
        on another server (docs/adapter-decisions/postgres.md §6)."""
        with self._pool.connection() as conn, conn.cursor() as cur:
            if conn.autocommit:
                cur.execute("begin")
            if lenient_text:
                cur.adapters.register_loader("text", _LenientTextLoader)
            # Dates render in ISO form, so a cell's text reads back (`spec/protocol.md` §5.4.2).
            # Compiling the column query would cost more than running it
            # (docs/adapter-decisions/postgres.md §6).
            cur.execute(
                "select set_config('transaction_read_only', 'on', true), "
                "set_config('statement_timeout', %s, true), set_config('datestyle', 'ISO', true), "
                "set_config('jit', 'off', true)",
                [f"{int(timeout_secs)}s"],
            )
            yield cur
            # Not `conn.rollback()`: psycopg then drops its prepared statements, and
            # Postgres plans the catalog lookups again on every request.
            conn.pgconn.exec_(b"rollback")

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

    def _listed_table_oid(self, cur: psycopg.Cursor, schema: str, table: str) -> int:
        return self._listed_table(cur, schema, table).oid

    def _listed_table(self, cur: psycopg.Cursor, schema: str, table: str) -> _PgTable:
        # Resolves table to its OID iff list_tables lists it in schema: the
        # check every table-scoped operation needs before touching
        # request-supplied SQL. Shares list_tables' _LISTED_RELKIND_SQL, so the
        # gate and the listing stay in lockstep (docs/adapter-decisions.md
        # §5.2/§5.3).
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
            f"where n.nspname = %s and c.relname = %s and {_LISTED_RELKIND_SQL}",
            (schema, table),
        )
        row = cur.fetchone()
        if row is None:
            raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.TABLE)
        return _PgTable(oid=row[0], unkeyed_parent=row[1])

    def _column_type(self, cur: psycopg.Cursor, schema: str, table: str, oid: int, column: str) -> str:
        """The data_type of `column`, which must exactly match a readable column of the table `oid`."""
        for col in _readable_columns(cur, schema, table, oid):
            if col.name == column:
                return col.data_type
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
                "order by c.relname",
                (resolved,),
            )
            return list(cur.fetchall())

    @wrap_driver_errors(psycopg.Error)
    def query_table(self, schema: str | None, table: str, opts: QueryOpts) -> TableData:
        with self._cursor(opts.timeout_secs, lenient_text=True) as cur:
            resolved_schema = self._resolve_schema(cur, schema)
            found = self._listed_table(cur, resolved_schema, table)

            # The join route's lookup, so both routes report the same columns; its
            # names are the live catalog's, so they also serve as the allow-list.
            meta = self._table_meta(cur, resolved_schema, table, found)
            columns = [c.column_info() for c in meta.columns]
            plan = plan_table(meta, opts)
            # The statement is built from catalog names and generated aliases
            # only; every value is a bound parameter.
            body, values = build_select(plan, _JOIN_DIALECT)
            params = (*values, opts.limit, opts.offset)
            pg_rows = _read(cur, f"select {body}", params, plan.compares, sort=opts.sort)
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
        """Column metadata of a table already found by `_listed_table`."""
        readable = _readable_columns(cur, schema, table, found.oid)
        keys = _key_facts(cur, found.oid)
        pk_columns, fk_columns = key_columns(keys.constraints, schema, found.unkeyed_parent)
        unique = unique_keys(keys.indexes, found.unkeyed_parent)
        if primary_key_is_partial([c.name for c in readable], unique):
            pk_columns = set()
        columns = [
            dataclasses.replace(
                c.meta(), key=column_key(c.name, pk_columns, fk_columns), references=fk_columns.get(c.name)
            )
            for c in readable
        ]
        return TableMeta(
            schema=schema,
            name=table,
            columns=columns,
            order_keys=tie_break_keys(columns, unique),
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
                    found = self._listed_table(cur, *key)
                    metas[key] = self._table_meta(cur, *key, found)
                except NotAllowed as e:
                    raise unknown_join_table(e, key[1]) from None
            tables.append(metas[key])
        return plan_join(spec, tables, opts)

    @wrap_driver_errors(psycopg.Error)
    def count_table(self, schema: str | None, table: str, opts: CountOpts) -> RowCount:
        with self._cursor(opts.timeout_secs, lenient_text=True) as cur:
            resolved_schema = self._resolve_schema(cur, schema)
            found = self._listed_table(cur, resolved_schema, table)
            meta = self._table_meta(cur, resolved_schema, table, found)
            where_clause, values = table_where_clause(opts.filter or [], meta, _JOIN_DIALECT)
            # Identifiers are catalog-validated as in query_table; every value is a bound parameter.
            sql = f"select count(*) from {_quote_ident(resolved_schema)}.{_quote_ident(table)}{where_clause}"
            return RowCount(_read(cur, sql, values, bool(opts.filter))[0][0])

    @wrap_driver_errors(psycopg.Error)
    def count_join(self, schema: str | None, spec: JoinSpec, opts: CountOpts) -> RowCount:
        with self._cursor(opts.timeout_secs, lenient_text=True) as cur:
            listed = self._list_schemas(cur)
            resolved_schema = self._resolve_schema_among(cur, listed, schema)
            join_opts = JoinOpts.for_count(opts.timeout_secs, opts.filter)
            plan = self._plan_join(cur, listed, resolved_schema, spec, join_opts)
            # Built from catalog names and generated aliases only.
            body, values = build_count(plan, _JOIN_DIALECT)
            return RowCount(_read(cur, f"select {body}", values, plan.compares)[0][0])

    @wrap_driver_errors(psycopg.Error)
    def value_counts(self, schema: str | None, table: str, opts: ValueCountsOpts) -> ValueCounts:
        with self._cursor(opts.timeout_secs, lenient_text=True) as cur:
            resolved_schema = self._resolve_schema(cur, schema)
            found = self._listed_table(cur, resolved_schema, table)
            meta = self._table_meta(cur, resolved_schema, table, found)
            # Identifiers are catalog-validated as in query_table; every value is a bound parameter.
            from_ = f"{_quote_ident(resolved_schema)}.{_quote_ident(table)}"
            body, values = build_table_value_counts(meta, from_, opts.column, opts.filter or [], _JOIN_DIALECT)
            rows = _read(cur, f"select {body}", values, bool(opts.filter), group=opts.column)
            return ValueCounts.from_rows(rows, lambda v: v)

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
            rows = _read(cur, f"select {body}", values, plan.compares, group=opts.column)
            return ValueCounts.from_rows(rows, lambda v: v)

    @wrap_driver_errors(psycopg.Error)
    def query_join(self, schema: str | None, spec: JoinSpec, opts: JoinOpts) -> JoinData:
        with self._cursor(opts.timeout_secs, lenient_text=True) as cur:
            listed = self._list_schemas(cur)
            resolved_schema = self._resolve_schema_among(cur, listed, schema)
            plan = self._plan_join(cur, listed, resolved_schema, spec, opts)

            # The statement is built from catalog names and generated
            # aliases only; every value is a bound parameter.
            body, values = build_select(plan, _JOIN_DIALECT)
            params = (*values, opts.limit + 1, opts.offset)
            pg_rows = _read(cur, f"select {body}", params, plan.compares, sort=opts.sort)
            rows, has_more = plan.rows_from(pg_rows, opts.limit, lambda v: None if v is None else str(v))
            return JoinData(columns=plan.column_infos(resolved_schema), rows=rows, has_more=has_more)

    @wrap_driver_errors(psycopg.Error)
    def common_values(self, schema: str | None, table: str, column: str) -> list[tuple[str, float]]:
        with self._cursor(CATALOG_TIMEOUT_SECS) as cur:
            resolved_schema = self._resolve_schema(cur, schema)
            oid = self._listed_table_oid(cur, resolved_schema, table)
            data_type = self._column_type(cur, resolved_schema, table, oid, column)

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
            target_oid = self._listed_table_oid(cur, resolved_schema, table)

            # pg_catalog, not information_schema: the reverse (confrelid)
            # filter over the standard-SQL views runs 20-40x slower on a
            # large catalog (docs/adapter-decisions.md §5.9).
            # has_schema_privilege is the per-referrer gate and works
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
            # Both ends are in a schema §5.7 lists, so the diagram never leads
            # out of that list. schema_keys comes first:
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
                "  and has_schema_privilege(tc.relnamespace, 'USAGE') "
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
            oid = self._listed_table_oid(cur, resolved_schema, table)
            keys = _key_facts(cur, oid)
        out = Structure()
        out.indexes = structure_indexes(keys.indexes)
        out.constraints = structure_constraints(keys.constraints, resolved_schema)
        return out


# Maps pg_constraint.confdeltype/confupdtype to the vocabulary of spec/protocol.md §5.10.
_FK_ACTIONS = {"c": "CASCADE", "r": "RESTRICT", "n": "SET NULL", "d": "SET DEFAULT", "a": "NO ACTION"}
