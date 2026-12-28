//! Writes a whole seed file for one dialect from the table model and the
//! generated rows.

use std::fmt::Write as _;

use crate::data;
use crate::dialect::{Analyze, Comments, Dialect, Engine};
use crate::fixtures;
use crate::model::{self, Col, Fk, Index, Table};
use crate::value::{Rows, V};

/// `_conformance_meta.seed_version`: the runner compares it with the same
/// file to catch a stale seed. Bump the file when the seed's shape changes
/// in a way conformance tests depend on.
const CONFORMANCE_VERSION: &str = include_str!("../../../conformance/seed/VERSION");

pub fn seed(d: &Dialect) -> String {
    let data = data::generate();
    let tables = model::default_schema(d);
    let warehouse = if d.schemas {
        model::warehouse()
    } else {
        Vec::new()
    };
    let mut out = String::new();

    header(&mut out, d);
    drops(&mut out, d, &tables);
    if d.schemas {
        let decoy = model::decoy();
        create_schema(&mut out, d, "other_schema");
        create_table(&mut out, d, &decoy);
        let labels = model::DECOY_LABELS
            .iter()
            .map(|l| vec![V::text(*l)])
            .collect();
        insert(
            &mut out,
            d,
            &Rows {
                schema: decoy.schema,
                table: decoy.name,
                identity: Some("id"),
                columns: &["label"],
                rows: labels,
            },
        );
    }
    if d.enum_types {
        for (name, values) in model::ENUMS {
            let values: Vec<String> = values.iter().map(|v| d.text(v)).collect();
            writeln!(out, "create type {name} as enum ({});", values.join(", ")).unwrap();
        }
        out.push('\n');
    }
    for t in &tables {
        create_table(&mut out, d, t);
    }
    comment_statements(&mut out, d, &tables);
    if d.schemas {
        create_schema(&mut out, d, "warehouse");
        for t in &warehouse {
            create_table(&mut out, d, t);
        }
        comment_statements(&mut out, d, &warehouse);
        if d.home_schema_fk_via_dynamic_sql {
            home_schema_fks(&mut out, d, &warehouse);
        }
    }

    for r in &data.default_schema {
        insert(&mut out, d, r);
    }
    insert(&mut out, d, &fixtures::page_hits());
    out.push_str(fixtures::typed_samples_insert(d));
    insert(&mut out, d, &fixtures::json_docs(d));
    out.push_str(&fixtures::engine_tables_insert(d));
    if d.schemas {
        for r in &data.warehouse {
            insert(&mut out, d, r);
        }
    }

    analyze(&mut out, d, tables.iter().chain(&warehouse));
    views(&mut out, d);
    conformance_meta(&mut out, d);
    out
}

fn header(out: &mut String, d: &Dialect) {
    writeln!(
        out,
        "-- GENERATED FILE — do not hand-edit.\n\
         -- Source: tools/seed-gen (`mise run conformance:seed-gen`).\n\
         -- The {} conformance seed. Every engine's seed holds the same rows,\n\
         -- rendered from one table model; conformance/seed/README.md lists what the\n\
         -- fixtures exercise.\n\
         -- Apply with: {}\n\
         -- Idempotent: drops and recreates its own tables{}.\n",
        d.label,
        d.apply,
        if d.schemas { " and schemas" } else { "" },
    )
    .unwrap();
    out.push_str(d.preamble);
    out.push('\n');
}

fn create_schema(out: &mut String, d: &Dialect, name: &str) {
    writeln!(out, "create {} {};\n", d.schema_kind, d.ident(name)).unwrap();
}

fn drops(out: &mut String, d: &Dialect, tables: &[Table]) {
    let cascade = if d.drop_cascade { " cascade" } else { "" };
    if d.schemas {
        for name in ["other_schema", "warehouse"] {
            writeln!(
                out,
                "drop {} if exists {}{cascade};",
                d.schema_kind,
                d.ident(name)
            )
            .unwrap();
        }
    }
    if d.materialized_views {
        out.push_str("drop materialized view if exists order_totals_by_status;\n");
    }
    out.push_str("drop view if exists active_users;\n");
    for t in tables.iter().rev() {
        writeln!(out, "drop table if exists {}{cascade};", d.ident(t.name)).unwrap();
    }
    if d.enum_types {
        for (name, _) in model::ENUMS.iter().rev() {
            writeln!(out, "drop type if exists {name}{cascade};").unwrap();
        }
    }
    out.push_str(d.after_drops);
    out.push('\n');
}

/// Whether `fk`, on a table outside the default schema, points into it.
fn into_home_schema(t: &Table, fk: &Fk) -> bool {
    t.schema.is_some() && fk.schema.is_none()
}

fn fk_target(d: &Dialect, t: &Table, fk: &Fk) -> String {
    let schema = match (t.schema, fk.schema) {
        (Some(_), None) => d.home_schema,
        (Some(_), Some(s)) => Some(s),
        (None, s) => s,
    };
    let mut s = format!("{}({})", d.qualified(schema, fk.table), d.ident(fk.column));
    if let Some(action) = fk.on_delete {
        write!(s, " on delete {action}").unwrap();
    }
    if let Some(action) = fk.on_update {
        write!(s, " on update {action}").unwrap();
    }
    s
}

fn column(d: &Dialect, t: &Table, c: &Col) -> String {
    let mut s = format!("{} {}", d.ident(c.name), d.ty(c.ty, t.keyed(c.name)))
        .trim_end()
        .to_string();
    if c.pk {
        s.push_str(" primary key");
    }
    if c.not_null || (c.pk && d.primary_key_allows_null) {
        s.push_str(" not null");
    }
    if c.unique {
        s.push_str(" unique");
    }
    if let Some(default) = c.default.and_then(|v| d.default(v)) {
        write!(s, " default {default}").unwrap();
    }
    if !d.table_level_constraints {
        if let Some((name, expr)) = c.check {
            write!(s, " constraint {} check ({expr})", d.ident(name)).unwrap();
        }
        if let Some(fk) = &c.fk {
            write!(s, " references {}", fk_target(d, t, fk)).unwrap();
        }
    }
    if let (Comments::Inline, Some(text)) = (d.comments, c.comment) {
        write!(s, " comment {}", d.text(text)).unwrap();
    }
    s
}

fn idents(d: &Dialect, names: &[&str]) -> String {
    names
        .iter()
        .map(|n| d.ident(n))
        .collect::<Vec<_>>()
        .join(", ")
}

fn create_table(out: &mut String, d: &Dialect, t: &Table) {
    for line in t.note.lines() {
        writeln!(out, "-- {line}").unwrap();
    }
    let mut lines: Vec<String> = t.cols.iter().map(|c| column(d, t, c)).collect();
    if !t.pk.is_empty() {
        lines.push(format!("primary key ({})", idents(d, t.pk)));
    }
    for u in t.uniques {
        if d.table_level_constraints {
            let name = format!("{}_{}_key", t.name, u.join("_"));
            lines.push(format!(
                "constraint {} unique ({})",
                d.ident(&name),
                idents(d, u)
            ));
        } else {
            lines.push(format!("unique ({})", idents(d, u)));
        }
    }
    if d.table_level_constraints {
        for c in &t.cols {
            if let Some(fk) = c.fk.filter(|fk| !into_home_schema(t, fk)) {
                let name = format!("{}_{}_fkey", t.name, c.name);
                lines.push(format!(
                    "constraint {} foreign key ({}) references {}",
                    d.ident(&name),
                    d.ident(c.name),
                    fk_target(d, t, &fk)
                ));
            }
            if let Some((name, expr)) = c.check {
                lines.push(format!("constraint {} check ({expr})", d.ident(name)));
            }
        }
    }
    for f in &t.fks {
        let target = format!("{}({})", d.ident(f.table), idents(d, f.target));
        if d.table_level_constraints {
            let name = format!("{}_{}_fkey", t.name, f.columns.join("_"));
            lines.push(format!(
                "constraint {} foreign key ({}) references {target}",
                d.ident(&name),
                idents(d, f.columns)
            ));
        } else {
            lines.push(format!(
                "foreign key ({}) references {target}",
                idents(d, f.columns)
            ));
        }
    }
    write!(
        out,
        "create table {} (\n    {}\n)",
        d.qualified(t.schema, t.name),
        lines.join(",\n    ")
    )
    .unwrap();
    if t.strict && d.engine == Engine::Sqlite {
        out.push_str(" strict");
    }
    if t.without_rowid && d.engine == Engine::Sqlite {
        out.push_str(" without rowid");
    }
    if let (Comments::Inline, Some(text)) = (d.comments, t.comment) {
        write!(out, " comment = {}", d.text(text)).unwrap();
    }
    out.push_str(";\n");
    for i in &t.indexes {
        if let Some(sql) = index(d, t, i) {
            writeln!(out, "{sql}").unwrap();
        }
    }
    out.push('\n');
}

fn index(d: &Dialect, t: &Table, i: &Index) -> Option<String> {
    if (i.has_expression() && !d.expression_indexes)
        || (i.predicate.is_some() && !d.partial_indexes)
    {
        return None;
    }
    let keys: Vec<String> = i
        .keys
        .iter()
        .map(|k| {
            if k.contains('(') {
                k.to_string()
            } else {
                d.ident(k)
            }
        })
        .collect();
    let mut s = format!(
        "create {}index {} on {} ({})",
        if i.unique { "unique " } else { "" },
        d.ident(i.name),
        d.qualified(t.schema, t.name),
        keys.join(", ")
    );
    if !i.include.is_empty() && d.include_columns {
        write!(s, " include ({})", idents(d, i.include)).unwrap();
    }
    if let Some(p) = i.predicate {
        write!(s, " where {p}").unwrap();
    }
    s.push(';');
    Some(s)
}

/// A deliberately partial set: most tables and columns carry no comment, so
/// the no-comment path is exercised too.
fn comment_statements(out: &mut String, d: &Dialect, tables: &[Table]) {
    if d.comments != Comments::Statements {
        return;
    }
    for t in tables {
        let name = d.qualified(t.schema, t.name);
        let mut any = false;
        if let Some(text) = t.comment {
            writeln!(out, "comment on table {name} is {};", d.text(text)).unwrap();
            any = true;
        }
        for c in t.cols.iter().filter(|c| c.comment.is_some()) {
            writeln!(
                out,
                "comment on column {name}.{} is {};",
                d.ident(c.name),
                d.text(c.comment.unwrap())
            )
            .unwrap();
            any = true;
        }
        if any {
            out.push('\n');
        }
    }
}

/// The default schema's name comes from the connection, so a foreign key
/// into it from another schema is built with `database()` at load time.
fn home_schema_fks(out: &mut String, d: &Dialect, tables: &[Table]) {
    out.push_str("set @home = replace(database(), '`', '``');\n");
    for t in tables {
        for c in &t.cols {
            let Some(fk) = c.fk.filter(|fk| into_home_schema(t, fk)) else {
                continue;
            };
            let name = format!("{}_{}_fkey", t.name, c.name);
            let ddl = format!(
                "alter table {} add constraint {} foreign key ({}) references ",
                d.qualified(t.schema, t.name),
                d.ident(&name),
                d.ident(c.name)
            );
            writeln!(
                out,
                "set @ddl = concat({}, '`', @home, '`.', {});\n\
                 prepare stmt from @ddl;\n\
                 execute stmt;\n\
                 deallocate prepare stmt;",
                d.text(&ddl),
                d.text(&format!("{}({})", d.ident(fk.table), d.ident(fk.column))),
            )
            .unwrap();
        }
    }
    out.push('\n');
}

/// One multi-row `insert` for a table's rows; nothing when empty.
pub fn insert(out: &mut String, d: &Dialect, r: &Rows) {
    if r.rows.is_empty() {
        return;
    }
    let explicit_id = r.identity.filter(|_| d.explicit_identity_values);
    let columns: Vec<String> = explicit_id
        .iter()
        .chain(r.columns.iter())
        .map(|c| d.ident(c))
        .collect();
    writeln!(
        out,
        "insert into {} ({}) values",
        d.qualified(r.schema, r.table),
        columns.join(", ")
    )
    .unwrap();
    let n = r.rows.len();
    for (i, row) in r.rows.iter().enumerate() {
        let mut cells: Vec<String> = Vec::with_capacity(row.len() + 1);
        if explicit_id.is_some() {
            cells.push((i + 1).to_string());
        }
        cells.extend(row.iter().map(|v| v.sql(d)));
        let sep = if i + 1 == n { ";\n\n" } else { ",\n" };
        write!(out, "    ({}){sep}", cells.join(", ")).unwrap();
    }
}

fn analyze<'a>(out: &mut String, d: &Dialect, tables: impl Iterator<Item = &'a Table>) {
    let names: Vec<String> = tables
        .filter(|t| t.analyze)
        .map(|t| d.qualified(t.schema, t.name))
        .collect();
    match d.analyze {
        Analyze::PerTable => {
            out.push_str(
                "-- Refreshes the row estimates; feature_flags is left out: the\n\
                 -- never-analyzed fixture.\n",
            );
            for name in &names {
                writeln!(out, "analyze {name};").unwrap();
            }
        }
        Analyze::OneStatement => {
            out.push_str(
                "-- Refreshes the row estimates; feature_flags is left out: the\n\
                 -- never-analyzed fixture.\n",
            );
            writeln!(out, "analyze table {};", names.join(", ")).unwrap();
        }
    }
    out.push('\n');
}

fn views(out: &mut String, d: &Dialect) {
    out.push_str(
        "-- /api/tables lists views with their kind (spec §5.2); a view keeps no row estimate.\n",
    );
    writeln!(out, "{}", model::ACTIVE_USERS_VIEW).unwrap();
    if d.materialized_views {
        out.push_str(
            "create materialized view order_totals_by_status as\n\
             \x20   select status, count(*) as order_count, sum(total_cents) as total_cents from orders group by status;\n\
             analyze order_totals_by_status;\n",
        );
    }
    out.push('\n');
}

/// The sentinel row. `checksum` hashes everything written before it, so it
/// must stay the last thing written; it is informational only.
fn conformance_meta(out: &mut String, d: &Dialect) {
    let checksum = format!("{:016x}", fnv1a64(out));
    writeln!(
        out,
        "insert into {} (seed_version, dialect, checksum, generated_at) values ({}, {}, {}, {});",
        d.ident("_conformance_meta"),
        d.text(CONFORMANCE_VERSION.trim()),
        d.text(d.name),
        d.text(&checksum),
        d.ts_minus_mins(0),
    )
    .unwrap();
}

fn fnv1a64(data: &str) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in data.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}
