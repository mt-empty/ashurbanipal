//! What differs between engines: one `Dialect` value per engine, made of
//! capability flags plus type and literal spelling. `render` branches only
//! on the flags; the spelling functions here (`ident`, `ty`, `default` and
//! the literal functions) match on the engine, and so do the per-engine
//! fixtures in `fixtures`. `main`'s module doc lists every step to add an
//! engine.

use uuid::Uuid;

use crate::model::{Default, Ty};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Engine {
    Postgres,
    Mysql,
    Sqlite,
}

/// How table and column comments are written, if at all.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Comments {
    /// `comment on table …` statements after the tables.
    Statements,
    /// Inline `COMMENT '…'` on columns and `COMMENT = '…'` on tables.
    Inline,
    None,
}

pub struct Dialect {
    pub engine: Engine,
    /// `_conformance_meta.dialect`, which the conformance runner reads.
    pub name: &'static str,
    /// Tables can live outside the default schema (`other_schema`, `warehouse`).
    pub schemas: bool,
    /// A foreign key into the default schema from another schema must be
    /// added by dynamic SQL, since the default schema's name comes from the
    /// connection (MySQL: the database name).
    pub home_schema_fk_via_dynamic_sql: bool,
    /// `create type … as enum`; otherwise an enum column is a plain string.
    pub enum_types: bool,
    pub comments: Comments,
    /// Defaults that call a function or are JSON (`now()`, `gen_random_uuid()`,
    /// `'{}'`): only for the host app's own writes, so engines without a
    /// portable spelling skip them.
    pub function_defaults: bool,
    /// Foreign keys and check constraints are written as table constraints,
    /// because the engine ignores column-level `references`.
    pub table_level_constraints: bool,
    /// Index features beyond plain column lists.
    pub include_columns: bool,
    pub partial_indexes: bool,
    pub expression_indexes: bool,
    pub materialized_views: bool,
    /// Rows of an identity table carry their id, instead of the engine
    /// assigning it, so foreign keys never depend on assignment order.
    pub explicit_identity_values: bool,
    /// A primary key alone doesn't forbid NULL (SQLite, outside an
    /// `INTEGER PRIMARY KEY`), so key columns also get `not null`.
    pub primary_key_allows_null: bool,
    /// A JSON column stores any text without checking it.
    pub json_accepts_any_text: bool,
    pub analyze: Analyze,
    /// The default schema's name, for a foreign key into it from another
    /// schema; `None` when the engine cannot name it in static SQL.
    pub home_schema: Option<&'static str>,
    /// What `create … x` calls a schema: `schema`, or `database` on MySQL.
    pub schema_kind: &'static str,
    /// `drop … cascade` exists and is needed for dependent objects.
    pub drop_cascade: bool,
    /// Header text: the engine's name and how to load the file.
    pub label: &'static str,
    pub apply: &'static str,
    /// Statements before the drops, and right after them.
    pub preamble: &'static str,
    pub after_drops: &'static str,
}

/// How the seed refreshes the engine's row estimates.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Analyze {
    /// `analyze t;` per table, skipping the never-analyzed fixture.
    PerTable,
    /// One `analyze table a, b, …;`, skipping the never-analyzed fixture.
    OneStatement,
}

pub const POSTGRES: Dialect = Dialect {
    engine: Engine::Postgres,
    name: "postgres",
    schemas: true,
    home_schema_fk_via_dynamic_sql: false,
    enum_types: true,
    comments: Comments::Statements,
    function_defaults: true,
    table_level_constraints: false,
    include_columns: true,
    partial_indexes: true,
    expression_indexes: true,
    materialized_views: true,
    explicit_identity_values: false,
    primary_key_allows_null: false,
    json_accepts_any_text: false,
    analyze: Analyze::PerTable,
    home_schema: Some("public"),
    schema_kind: "schema",
    drop_cascade: true,
    label: "Postgres",
    apply: "psql \"$DSN\" -f this file",
    preamble: "create extension if not exists pgcrypto;\n",
    // The types of `comparable_types`; a domain over a domain keeps the inner one's check.
    after_drops: "\
drop domain if exists comparable_nested_list, comparable_list, comparable_nested_label, comparable_label_domain, comparable_price, comparable_amount cascade;
drop type if exists comparable_pair, comparable_label cascade;
create type comparable_label as enum ('b', '1', '10');
create type comparable_pair as (n integer, note text);
create domain comparable_amount as numeric check (value > 0);
create domain comparable_price as comparable_amount;
create domain comparable_label_domain as comparable_label;
create domain comparable_nested_label as comparable_label_domain;
create domain comparable_list as integer[];
create domain comparable_nested_list as comparable_list;
",
};

pub const MYSQL: Dialect = Dialect {
    engine: Engine::Mysql,
    name: "mysql",
    schemas: true,
    home_schema_fk_via_dynamic_sql: true,
    enum_types: false,
    comments: Comments::Inline,
    function_defaults: false,
    table_level_constraints: true,
    include_columns: false,
    partial_indexes: false,
    // MySQL has functional key parts, MariaDB does not.
    expression_indexes: false,
    materialized_views: false,
    explicit_identity_values: true,
    primary_key_allows_null: false,
    json_accepts_any_text: false,
    analyze: Analyze::OneStatement,
    home_schema: None,
    schema_kind: "database",
    drop_cascade: false,
    label: "MySQL 8 / MariaDB 11",
    apply: "mysql --host=H --user=U --password=PW DB < this file",
    preamble: "set names utf8mb4;\nset foreign_key_checks = 0;\n",
    after_drops: "set foreign_key_checks = 1;\n",
};

pub const SQLITE: Dialect = Dialect {
    engine: Engine::Sqlite,
    name: "sqlite",
    schemas: false,
    home_schema_fk_via_dynamic_sql: false,
    enum_types: false,
    comments: Comments::None,
    function_defaults: false,
    table_level_constraints: false,
    include_columns: false,
    partial_indexes: true,
    expression_indexes: true,
    materialized_views: false,
    explicit_identity_values: true,
    primary_key_allows_null: true,
    json_accepts_any_text: true,
    analyze: Analyze::PerTable,
    home_schema: None,
    schema_kind: "schema",
    drop_cascade: false,
    label: "SQLite",
    apply: "sqlite3 DB_FILE < this file",
    preamble: "pragma foreign_keys = off;\n",
    after_drops: "pragma foreign_keys = on;\n",
};

pub const ANCHOR_TS: &str = "2026-07-19 00:00:00+00";
pub const ANCHOR_TS_NAIVE: &str = "2026-07-19 00:00:00";
pub const ANCHOR_DATE: &str = "2026-07-19";

impl Dialect {
    pub fn ident(&self, name: &str) -> String {
        match self.engine {
            Engine::Mysql => format!("`{}`", name.replace('`', "``")),
            Engine::Postgres | Engine::Sqlite => name.to_string(),
        }
    }

    /// `schema.table`, or bare `table` in the default schema.
    pub fn qualified(&self, schema: Option<&str>, table: &str) -> String {
        match schema {
            Some(s) => format!("{}.{}", self.ident(s), self.ident(table)),
            None => self.ident(table),
        }
    }

    /// A column type. `keyed` is true when the column is part of a key or
    /// index, which MySQL cannot build over an unbounded `text`.
    pub fn ty(&self, ty: Ty, keyed: bool) -> String {
        use Ty::*;
        let s: &str = match (self.engine, ty) {
            (_, Raw(spelling)) => spelling,
            (Engine::Postgres, Uuid) => "uuid",
            (Engine::Postgres, BigIdentity) => "bigint generated always as identity",
            (Engine::Postgres, Int) => "integer",
            (Engine::Postgres, SmallInt) => "smallint",
            (Engine::Postgres, BigInt) => "bigint",
            (Engine::Postgres, Numeric(p, s)) => return format!("numeric({p},{s})"),
            (Engine::Postgres, Real) => "real",
            (Engine::Postgres, Bool) => "boolean",
            (Engine::Postgres, Text) => "text",
            (Engine::Postgres, Varchar(n)) => return format!("varchar({n})"),
            (Engine::Postgres, Enum(name)) => name,
            (Engine::Postgres, Jsonb) => "jsonb",
            (Engine::Postgres, Json) => "json",
            (Engine::Postgres, TextArray) => "text[]",
            (Engine::Postgres, Inet) => "inet",
            (Engine::Postgres, Bytea) => "bytea",
            (Engine::Postgres, TimestampTz) => "timestamptz",
            (Engine::Postgres, Date) => "date",

            (Engine::Mysql, Uuid) => "char(36)",
            (Engine::Mysql, BigIdentity) => "bigint not null auto_increment",
            (Engine::Mysql, Int) => "int",
            (Engine::Mysql, SmallInt) => "smallint",
            (Engine::Mysql, BigInt) => "bigint",
            (Engine::Mysql, Numeric(p, s)) => return format!("decimal({p},{s})"),
            (Engine::Mysql, Real) => "float",
            (Engine::Mysql, Bool) => "boolean",
            (Engine::Mysql, Text) if keyed => "varchar(255)",
            (Engine::Mysql, Text) => "text",
            (Engine::Mysql, Varchar(n)) => return format!("varchar({n})"),
            (Engine::Mysql, Enum(name)) => {
                let (_, labels) = crate::model::ENUMS
                    .iter()
                    .find(|(n, _)| *n == name)
                    .unwrap_or_else(|| panic!("enum {name} is not in model::ENUMS"));
                let labels: Vec<String> = labels.iter().map(|l| format!("'{l}'")).collect();
                return format!("enum({})", labels.join(","));
            }
            (Engine::Mysql, Jsonb | Json | TextArray) => "json",
            (Engine::Mysql, Inet) => "varchar(45)",
            (Engine::Mysql, Bytea) => "longblob",
            (Engine::Mysql, TimestampTz) => "datetime",
            (Engine::Mysql, Date) => "date",

            (Engine::Sqlite, Uuid | Text | Varchar(_) | Enum(_) | Inet | TextArray) => "TEXT",
            (Engine::Sqlite, BigIdentity | Int | SmallInt | BigInt | Bool) => "INTEGER",
            (Engine::Sqlite, Numeric(p, s)) => return format!("NUMERIC({p},{s})"),
            (Engine::Sqlite, Real) => "REAL",
            (Engine::Sqlite, Jsonb | Json) => "JSON",
            (Engine::Sqlite, Bytea) => "BLOB",
            (Engine::Sqlite, TimestampTz) => "DATETIME",
            (Engine::Sqlite, Date) => "DATE",
        };
        s.to_string()
    }

    /// A column default, or `None` when this dialect skips it.
    pub fn default(&self, d: Default) -> Option<String> {
        use Default::*;
        let function = matches!(d, Now | CurrentDate | RandomUuid | JsonObject | JsonArray);
        if function && !self.function_defaults {
            return None;
        }
        Some(match d {
            Bool(b) => self.bool(b),
            Int(n) => n.to_string(),
            Str(s) => self.text(s),
            Now => "now()".into(),
            CurrentDate => "current_date".into(),
            RandomUuid => "gen_random_uuid()".into(),
            JsonObject => "'{}'".into(),
            JsonArray => "'[]'".into(),
        })
    }

    pub fn text(&self, s: &str) -> String {
        let s = s.replace('\'', "''");
        match self.engine {
            // MySQL's default sql_mode reads a backslash as an escape.
            Engine::Mysql => format!("'{}'", s.replace('\\', "\\\\")),
            Engine::Postgres | Engine::Sqlite => format!("'{s}'"),
        }
    }

    pub fn bool(&self, b: bool) -> String {
        match self.engine {
            Engine::Sqlite => (if b { "1" } else { "0" }).into(),
            Engine::Postgres | Engine::Mysql => b.to_string(),
        }
    }

    pub fn uuid(&self, id: Uuid) -> String {
        format!("'{id}'")
    }

    pub fn jsonb(&self, json: &str) -> String {
        match self.engine {
            Engine::Postgres => format!("{}::jsonb", self.text(json)),
            Engine::Mysql | Engine::Sqlite => self.text(json),
        }
    }

    pub fn text_array(&self, items: &[&str]) -> String {
        match self.engine {
            Engine::Postgres => format!(
                "array[{}]",
                items
                    .iter()
                    .map(|s| self.text(s))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            Engine::Mysql | Engine::Sqlite => {
                let json: Vec<String> = items.iter().map(|s| format!("\"{s}\"")).collect();
                self.text(&format!("[{}]", json.join(", ")))
            }
        }
    }

    pub fn inet(&self, ip: &str) -> String {
        match self.engine {
            Engine::Postgres => format!("{}::inet", self.text(ip)),
            Engine::Mysql | Engine::Sqlite => self.text(ip),
        }
    }

    pub fn bytes(&self, bytes: &[u8]) -> String {
        let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        match self.engine {
            Engine::Postgres => format!("'\\x{hex}'::bytea"),
            Engine::Mysql | Engine::Sqlite => format!("X'{hex}'"),
        }
    }

    /// The fixed anchor instant minus `mins` minutes. A fixed anchor keeps the
    /// rendered dates the same on every reseed.
    pub fn ts_minus_mins(&self, mins: u32) -> String {
        match self.engine {
            Engine::Postgres => format!("TIMESTAMPTZ '{ANCHOR_TS}' - interval '{mins} minutes'"),
            Engine::Mysql => format!("TIMESTAMP('{ANCHOR_TS_NAIVE}') - INTERVAL {mins} MINUTE"),
            Engine::Sqlite => format!("datetime('{ANCHOR_TS_NAIVE}', '-{mins} minutes')"),
        }
    }

    pub fn ts_minus_days(&self, days: u32) -> String {
        match self.engine {
            Engine::Postgres => format!("TIMESTAMPTZ '{ANCHOR_TS}' - interval '{days} days'"),
            Engine::Mysql => format!("TIMESTAMP('{ANCHOR_TS_NAIVE}') - INTERVAL {days} DAY"),
            Engine::Sqlite => format!("datetime('{ANCHOR_TS_NAIVE}', '-{days} days')"),
        }
    }

    pub fn date_minus_days(&self, days: u32) -> String {
        match self.engine {
            Engine::Postgres => format!("DATE '{ANCHOR_DATE}' - {days}"),
            Engine::Mysql => format!("DATE('{ANCHOR_DATE}') - INTERVAL {days} DAY"),
            Engine::Sqlite => format!("date('{ANCHOR_DATE}', '-{days} days')"),
        }
    }
}
