# Join and compare any type the database can

> **Status:** OPEN · **Priority:** P3 · **Area:** spec, ports, conformance, frontend, docs, e2e

The viewer refuses joins that the database allows. Two `inet` columns, two
`jsonb` columns or two MySQL `BIT` columns can't be joined or compared with
each other, though each engine does both.

It comes from the join rule's fixed list of types
([[40-server-side-table-joins]] §5.1). `spec/protocol.md` §5.11.2 gives a
reason only for floats. P3 because most joins use ids or text, which work.

## 1. What is blocked today

Counted from the types each manual documents, with a same-type join run on
every one (2026-12-26):

| Engine | Types | Database joins | Viewer joins |
|---|---|---|---|
| Postgres 19.0 | 40 | 34 | 15 |
| MySQL 9.7.4 | 38 | 38 | 23 |
| MariaDB 12.3.3 | 41 | 41 | 24 |

- Postgres itself refuses `json`, `xml`, `point`, `polygon`, `pg_snapshot`
  and `txid_snapshot`: they have no `=`.
- The counts leave out Postgres arrays, which the viewer blocks too, and
  `serial` types, which are integers. SQLite puts no column in class `other`.
- DBeaver has no type rule: the user writes the SQL and the database decides.

## 2. The rule

Decided 2026-12-26: two columns of the same type can be joined, or compared
in a filter (`value_column`, §5.4.2), whenever the database can compare them.

Two exceptions:

- **Postgres `box`, `circle` and `path`.** Their `=` does not mean the same
  shape. For `box` and `circle` it compares the area, so a 1×4 box equals a
  2×2 one. Two different paths of two points were equal too.
- **Floats** keep today's rules: no joins, because a join can silently miss
  rows, but a filter can compare them.

Pairs of different types that join today, such as `integer` with `numeric`,
stay as they are. This allows 29 types on Postgres, 36 on MySQL and 39 on
MariaDB.

## 3. To settle in the plan

- **How a port knows on Postgres.** A list of names misses extension types.
  The catalog can say whether a type has a default `btree` or `hash` operator
  class. That covers extension types and leaves out `box`, `circle` and
  `path` without naming them, but also `line` and `lseg`, whose `=` is right.
- **What the page reads.** Class `other` doesn't say whether two columns have
  the same type, or whether that type compares. `enum_type` (§5.4.1) already
  carries an identity for enums, and could do the same here.
- **What "the same type" means** for `bit(3)` with `bit(8)`, a domain with
  its base type, and arrays of different element types.
- **MariaDB `JSON`** is text there, so `{"a":1,"b":2}` and `{"b":2,"a":1}`
  should differ, while MySQL calls them equal. Check, then record it.
- **Ordering.** A filter also offers `<` and `>`. MySQL `VECTOR` has only
  equality, so equality and ordering may need separate answers.

## 4. Done when

- Each type in §1 that the rule allows has a conformance case for a join and
  a filter comparison, and each one it refuses is a 400, never a 500.
- The join form greys exactly the pairs the server refuses.
- `spec/protocol.md` §5.4.2 and §5.11.2 state the rule, and the engine pages
  in `docs/adapter-decisions/` list the exceptions.
