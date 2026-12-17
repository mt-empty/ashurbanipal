//! Hand-picked fixture rows. Most are the same on every engine;
//! `typed_samples` holds each engine's own edge values, so it is built per
//! engine by nature.

use crate::dialect::{Dialect, Engine};
use crate::model::{col, table, Table, Ty};
use crate::value::{Rows, V};

const TYPED_SAMPLES_NOTE: &str =
    "Edge values of every type a filter compares in its own type: each\n\
     cell's text must filter back to its row (spec/protocol.md §5.4.2).";

pub fn typed_samples_table(d: &Dialect) -> Table {
    let cols: &[(&str, &str)] = match d.engine {
        Engine::Postgres => &[
            ("smallint_v", "smallint"),
            ("integer_v", "integer"),
            ("bigint_v", "bigint"),
            ("numeric_v", "numeric"),
            ("real_v", "real"),
            ("double_v", "double precision"),
            ("date_v", "date"),
            ("timestamp_v", "timestamp"),
            ("timestamptz_v", "timestamptz"),
            ("time_v", "time"),
            ("timetz_v", "timetz"),
        ],
        Engine::Mysql => &[
            ("tinyint_v", "tinyint"),
            ("smallint_v", "smallint"),
            ("mediumint_v", "mediumint"),
            ("int_v", "int"),
            ("bigint_v", "bigint"),
            ("unsigned_v", "bigint unsigned"),
            ("decimal_v", "decimal(65,30)"),
            ("float_v", "float"),
            ("double_v", "double"),
            ("date_v", "date"),
            ("datetime_v", "datetime(6)"),
            ("timestamp_v", "timestamp(6) null default null"),
            ("time_v", "time(6)"),
        ],
        Engine::Sqlite => &[
            ("integer_v", "INTEGER"),
            ("numeric_v", "NUMERIC"),
            ("real_v", "REAL"),
            ("date_v", "DATE"),
            ("datetime_v", "DATETIME"),
            ("time_v", "TIME"),
        ],
    };
    let mut columns = vec![col("id", Ty::Int).pk()];
    columns.extend(cols.iter().map(|&(name, ty)| col(name, Ty::Raw(ty))));
    let note = match d.engine {
        Engine::Sqlite => {
            "Edge values of every type a filter compares in its own type: each\n\
             cell's text must filter back to its row (spec/protocol.md §5.4.2). REAL\n\
             values keep to 15 significant digits: SQLite before 3.52 renders no more\n\
             (docs/adapter-decisions.md §5.4.2). 1e999 is an infinity, rendered Inf."
        }
        Engine::Postgres | Engine::Mysql => TYPED_SAMPLES_NOTE,
    };
    table("typed_samples", columns).note(note)
}

pub fn typed_samples_insert(d: &Dialect) -> &'static str {
    match d.engine {
        Engine::Postgres => "insert into typed_samples values\n\
    \x20   (1, -32768, -2147483648, -9223372036854775808, -1234567890123456789012345678901234567890.5, '-3.4028235e38', '-1.7976931348623157e308', '0001-01-01 BC', '4713-01-01 00:00:00 BC', '0001-01-01 00:00:00+00 BC', '00:00:00', '00:00:00-15:59'),\n\
    \x20   (2, 32767, 2147483647, 9223372036854775807, 0.000000000000000000000000000001, '3.4028235e38', '1.7976931348623157e308', '9999-12-31', '9999-12-31 23:59:59.999999', '9999-12-31 23:59:59.999999+00', '23:59:59.999999', '23:59:59.999999+15:59'),\n\
    \x20   (3, 0, 0, 0, 'NaN', 'NaN', 'NaN', '10000-01-01', '294276-12-31 23:59:59', '2016-06-15 12:30:00+05:30', '24:00:00', '24:00:00+00'),\n\
    \x20   (4, -1, 1, -1, 'Infinity', 'Infinity', 'Infinity', 'infinity', 'infinity', 'infinity', '12:30:00.5', '10:00:00+05:30'),\n\
    \x20   (5, 1, -1, 1, '-Infinity', '-Infinity', '-Infinity', '-infinity', '-infinity', '-infinity', '00:00:00.000001', '12:00:00+00'),\n\
    \x20   (6, 7, 7, 7, 1.50, '-0', '-0', '2016-02-29', '2016-02-29 00:00:00', '1900-01-01 00:00:00+00', '09:05:00', '09:05:00-03'),\n\
    \x20   (7, 7, 7, 7, 0.1, '1e-38', '5e-324', '1970-01-01', '1970-01-01 00:00:00.123', '2038-01-19 03:14:07+00', '00:00:00', '00:00:00+00'),\n\
    \x20   (8, null, null, null, null, null, null, null, null, null, null, null);\n\n",
        // The zero date needs a mode without NO_ZERO_DATE.
        Engine::Mysql => "set @seed_sql_mode = @@session.sql_mode;\n\
set session sql_mode = '';\n\
insert into `typed_samples` values\n\
    \x20   (1, -128, -32768, -8388608, -2147483648, -9223372036854775808, 0, -99999999999999999999999999999999999.999999999999999999999999999999, -3.40282e38, -1.7976931348623157e308, '1000-01-01', '1000-01-01 00:00:00', '1970-01-01 00:00:01', '-838:59:59'),\n\
    \x20   (2, 127, 32767, 8388607, 2147483647, 9223372036854775807, 18446744073709551615, 99999999999999999999999999999999999.999999999999999999999999999999, 3.40282e38, 1.7976931348623157e308, '9999-12-31', '9999-12-31 23:59:59.999999', '2038-01-19 03:14:07.999999', '838:59:59'),\n\
    \x20   (3, 0, 0, 0, 0, 0, 1, 0.000000000000000000000000000001, 1.17549e-38, 2.2250738585072014e-308, '0000-00-00', '0000-00-00 00:00:00', '2016-06-15 12:30:00.5', '-00:00:01.5'),\n\
    \x20   (4, -1, 1, -1, 1, -1, 2, 1.5, 0.1, 0.1, '2016-02-29', '2016-02-29 12:30:00.000001', '2000-01-01 00:00:00', '00:00:00.000001'),\n\
    \x20   (5, 1, -1, 1, -1, 1, 3, -0.0, 1.5, 1.5, '2016-01-31', '2016-01-31 00:00:00', '1999-12-31 23:59:59', '23:59:59.999999'),\n\
    \x20   (6, null, null, null, null, null, null, null, null, null, null, null, null, null);\n\
set session sql_mode = @seed_sql_mode;\n\n",
        Engine::Sqlite => "insert into typed_samples values\n\
    \x20   (1, -9223372036854775808, -12345678901234.5, -1.79769313486231e308, '0001-01-01', '0001-01-01 00:00:00', '00:00:00'),\n\
    \x20   (2, 9223372036854775807, 0.000001, 1e308, '9999-12-31', '9999-12-31 23:59:59.999999', '23:59:59.999999'),\n\
    \x20   (3, 0, 1.50, -0.0, '2016-02-29', '2016-02-29T12:30:00', '24:00:00'),\n\
    \x20   (4, 1, '12', 1e-100, '2016-01-31', '2016-01-31 00:00:00.5', '12:30'),\n\
    \x20   (5, -1, 0.1, 0.1, '1970-01-01', '1970-01-01 00:00:00', '09:05:00'),\n\
    \x20   (6, 2, 1e999, -1e999, '2000-01-01', '2000-01-01 12:00:00', '00:00:01'),\n\
    \x20   (7, null, null, null, null, null, null);\n\n",
    }
}

/// Tables of types only one engine has, which a plain cast to text can't
/// read (spec/protocol.md §5.4.3).
pub fn engine_tables(d: &Dialect) -> Vec<Table> {
    match d.engine {
        Engine::Mysql => vec![table(
            "mysql_types",
            vec![
                col("id", Ty::Int).pk(),
                col("point_v", Ty::Raw("point")),
                col("geometry_v", Ty::Raw("geometry")),
            ],
        )
        .note(
            "Types `CAST(… AS CHAR)` can't read: MariaDB refuses them, MySQL returns\n\
             NULL. MariaDB 11.7+ and MySQL 9 also get a `vector_v` column, added at\n\
             load time so the seed still loads on older servers.",
        ),
        table(
            "long_values",
            vec![
                col("id", Ty::Int).pk(),
                col("longtext_v", Ty::Raw("longtext")),
                col("longblob_v", Ty::Raw("longblob")),
            ],
        )
        .note(
            "A value larger than MySQL's sort buffer, which a sort on the whole\n\
             value can't hold (error 1038).",
        )],
        Engine::Sqlite => vec![table(
            "strict_types",
            vec![col("id", Ty::Int).pk(), col("any_v", Ty::Raw("ANY"))],
        )
        .strict()
        .note(
            "An `ANY` column of a `STRICT` table keeps each value's storage class,\n\
             with no affinity to convert a compared value.",
        )],
        Engine::Postgres => Vec::new(),
    }
}

pub fn engine_tables_insert(d: &Dialect) -> &'static str {
    match d.engine {
        Engine::Mysql => "insert into `mysql_types` values\n\
    \x20   (1, ST_GeomFromText('POINT(1 2)', 4326), ST_GeomFromText('LINESTRING(0 0,1 1)')),\n\
    \x20   (2, ST_GeomFromText('POINT(3 4)'), null),\n\
    \x20   (3, null, null);\n\
set @seed_version = version();\n\
set @seed_major = cast(substring_index(@seed_version, '.', 1) as unsigned);\n\
set @seed_minor = cast(substring_index(substring_index(@seed_version, '.', 2), '.', -1) as unsigned);\n\
set @seed_vec_from = case\n\
    \x20   when @seed_version like '%MariaDB%' then if(@seed_major * 100 + @seed_minor >= 1107, 'VEC_FromText', null)\n\
    \x20   when @seed_major >= 9 then 'STRING_TO_VECTOR'\n\
    end;\n\
set @ddl = if(@seed_vec_from is null, 'do 0', 'alter table `mysql_types` add column `vector_v` vector(3)');\n\
prepare stmt from @ddl;\n\
execute stmt;\n\
deallocate prepare stmt;\n\
set @ddl = if(@seed_vec_from is null, 'do 0', concat('update `mysql_types` set `vector_v` = ', @seed_vec_from, '(''[1,2,3]'') where `id` = 1'));\n\
prepare stmt from @ddl;\n\
execute stmt;\n\
deallocate prepare stmt;\n\
insert into `long_values` values\n\
    \x20   (1, repeat('x', 300000), repeat('y', 300000)),\n\
    \x20   (2, 'a', 'b'),\n\
    \x20   (3, null, null);\n\n",
        Engine::Sqlite => "insert into strict_types values\n\
    \x20   (1, 1),\n\
    \x20   (2, '2'),\n\
    \x20   (3, 1.5),\n\
    \x20   (4, 'abc'),\n\
    \x20   (5, null);\n\n",
        Engine::Postgres => "",
    }
}

/// Inserted out of `(path, day)` order, so storage order differs from the
/// order §5.4's tie-break must produce. `hits` repeats, and `ref_code`
/// sorts `/home` before `/docs`, so tie-breaking on the wrong key shows.
pub fn page_hits() -> Rows {
    let row = |path: &str, day: &str, hits: i64, ref_code: Option<&str>, detail: Option<&str>| {
        vec![
            V::text(path),
            V::text(day),
            V::Int(hits),
            V::opt(ref_code, V::text),
            V::opt(detail, V::text),
        ]
    };
    Rows {
        schema: None,
        table: "page_hits",
        identity: None,
        columns: &["path", "day", "hits", "ref_code", "detail"],
        rows: vec![
            row("/pricing", "2026-07-03", 41, None, Some(r#"{"ms": 41}"#)),
            row("/docs", "2026-07-02", 12, Some("b"), Some(r#"{"ms": 12}"#)),
            row("/pricing", "2026-07-01", 12, None, None),
            row("/docs", "2026-07-03", 30, None, Some(r#"{"ms": 30}"#)),
            row("/home", "2026-07-02", 8, Some("a"), Some(r#"{"ms": 8}"#)),
            row("/docs", "2026-07-01", 12, None, None),
            row("/home", "2026-07-01", 30, None, Some(r#"{"ms": 9}"#)),
            row("/pricing", "2026-07-02", 27, None, Some(r#"{"ms": 27}"#)),
        ],
    }
}

/// Row 6 never yields a path value. Where a JSON column accepts any text,
/// it is not JSON at all; elsewhere it is a JSON string.
pub fn json_docs(d: &Dialect) -> Rows {
    const DOC1: &str = r#"{"status": "failed", "n": 10, "flag": true, "price": 1.50, "nested": {"k": "V"}, "arr": [{"user id": 42}], "a.b": "dot", "a b": "space", "*": "star", "ü": "umlaut"}"#;
    let docs: [Option<&str>; 6] = [
        Some(DOC1),
        Some(r#"{"status": "FAILED", "n": 9, "flag": false, "nested": null}"#),
        Some(r#"{"status": null}"#),
        Some("{}"),
        None,
        Some(if d.json_accepts_any_text {
            "not json"
        } else {
            r#""not json""#
        }),
    ];
    Rows {
        schema: None,
        table: "json_docs",
        identity: None,
        columns: &["id", "doc", "doc_json"],
        rows: docs
            .iter()
            .zip(1..)
            .map(|(doc, id)| vec![V::Int(id), V::opt(*doc, V::text), V::opt(*doc, V::text)])
            .collect(),
    }
}
