//! Hand-picked fixture rows. Most are the same on every engine;
//! `typed_samples` holds each engine's own edge values, so it is built per
//! engine by nature.

use crate::dialect::{Dialect, Engine};
use crate::model::{col, refs, table, Table, Ty};
use crate::value::{Rows, V};

const TYPED_SAMPLES_NOTE: &str =
    "Edge values of every type a filter compares in its own type: each\n\
     cell's text must filter back to its row, where the engine can read it\n\
     (spec/protocol.md §5.4.2).";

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
             cell's text must filter back to its row, where SQLite can read it\n\
             (spec/protocol.md §5.4.2). REAL values keep to 15 significant digits:\n\
             SQLite before 3.52 renders no more\n\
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

/// A column of every built-in Postgres type that accepts input, and `xml[]`:
/// its name, its type and row 1's value. A new Postgres type goes here by hand.
const BUILTIN_TYPES: [(&str, &str, &str); 76] = [
    ("bool_v", "boolean", "true"),
    ("bytea_v", "bytea", r"'\x00ff'"),
    ("char_v", r#""char""#, "'a'"),
    ("name_v", "name", "'abc'"),
    ("int8_v", "int8", "5"),
    ("int2_v", "int2", "5"),
    ("int2vector_v", "int2vector", "'1 2'"),
    ("int4_v", "int4", "5"),
    ("regproc_v", "regproc", "'now'"),
    ("text_v", "text", "'abc'"),
    ("oid_v", "oid", "5"),
    ("tid_v", "tid", "'(0,1)'"),
    ("xid_v", "xid", "'5'"),
    ("cid_v", "cid", "'5'"),
    ("oidvector_v", "oidvector", "'1 2'"),
    ("json_v", "json", r#"'{"a": 1}'"#),
    (
        "xml_v",
        "xml",
        r#"'<?xml version="1.0" encoding="UTF-8"?><a>1</a>'"#,
    ),
    ("xml_array_v", "xml[]", "'{<a>1</a>}'"),
    ("xid8_v", "xid8", "'5'"),
    ("point_v", "point", "'(1,2)'"),
    ("lseg_v", "lseg", "'[(1,2),(3,4)]'"),
    ("path_v", "path", "'((1,2),(3,4))'"),
    ("box_v", "box", "'(3,4),(1,2)'"),
    ("polygon_v", "polygon", "'((1,2),(3,4))'"),
    ("line_v", "line", "'{1,2,3}'"),
    ("circle_v", "circle", "'<(1,2),3>'"),
    ("float4_v", "float4", "0.1"),
    ("float8_v", "float8", "0.1"),
    ("money_v", "money", "1234.5::numeric::money"),
    ("macaddr_v", "macaddr", "'08:00:2b:01:02:03'"),
    ("macaddr8_v", "macaddr8", "'08:00:2b:01:02:03:04:05'"),
    ("inet_v", "inet", "'10.0.0.1/8'"),
    ("cidr_v", "cidr", "'10.0.0.0/8'"),
    ("aclitem_v", "aclitem", "'pg_monitor=r/pg_monitor'"),
    ("bpchar_v", "char(4)", "'ab'"),
    ("varchar_v", "varchar", "'abc'"),
    ("date_v", "date", "'2020-01-02'"),
    ("time_v", "time", "'01:02:03'"),
    ("timestamp_v", "timestamp", "'2020-01-02 01:02:03'"),
    ("timestamptz_v", "timestamptz", "'2020-01-02 01:02:03+00'"),
    ("interval_v", "interval", "'1 day 02:00:00'"),
    ("timetz_v", "timetz", "'01:02:03+00'"),
    ("bit_v", "bit(3)", "'101'"),
    ("varbit_v", "varbit", "'101'"),
    ("numeric_v", "numeric", "1.50"),
    ("refcursor_v", "refcursor", "'abc'"),
    ("regprocedure_v", "regprocedure", "'abs(integer)'"),
    ("regoper_v", "regoper", "'||/'"),
    ("regoperator_v", "regoperator", "'+(integer,integer)'"),
    ("regclass_v", "regclass", "'pg_class'"),
    ("regcollation_v", "regcollation", r#"'"C"'"#),
    ("regtype_v", "regtype", "'integer'"),
    ("regrole_v", "regrole", "'pg_monitor'"),
    ("regnamespace_v", "regnamespace", "'pg_catalog'"),
    ("regconfig_v", "regconfig", "'english'"),
    ("regdictionary_v", "regdictionary", "'simple'"),
    ("uuid_v", "uuid", "'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'"),
    ("pg_lsn_v", "pg_lsn", "'16/B374D848'"),
    ("tsvector_v", "tsvector", "'a b'"),
    ("tsquery_v", "tsquery", "'a & b'"),
    ("jsonb_v", "jsonb", r#"'{"a": 1}'"#),
    ("jsonpath_v", "jsonpath", "'$.a'"),
    ("txid_snapshot_v", "txid_snapshot", "'10:20:10,14'"),
    ("pg_snapshot_v", "pg_snapshot", "'10:20:10,14'"),
    ("int4range_v", "int4range", "'[1,5)'"),
    ("int8range_v", "int8range", "'[1,5)'"),
    ("numrange_v", "numrange", "'[1.5,5)'"),
    ("tsrange_v", "tsrange", "'[2020-01-01,2020-01-02)'"),
    ("tstzrange_v", "tstzrange", "'[2020-01-01,2020-01-02)'"),
    ("daterange_v", "daterange", "'[2020-01-01,2020-01-02)'"),
    ("int4multirange_v", "int4multirange", "'{[1,5)}'"),
    ("int8multirange_v", "int8multirange", "'{[1,5)}'"),
    ("nummultirange_v", "nummultirange", "'{[1.5,5)}'"),
    (
        "tsmultirange_v",
        "tsmultirange",
        "'{[2020-01-01,2020-01-02)}'",
    ),
    (
        "tstzmultirange_v",
        "tstzmultirange",
        "'{[2020-01-01,2020-01-02)}'",
    ),
    (
        "datemultirange_v",
        "datemultirange",
        "'{[2020-01-01,2020-01-02)}'",
    ),
];

/// `binary_keys` and `binary_refs`: a binary key, its value column and a
/// foreign key to it, each of its engine's own type.
fn binary_tables(key: &'static str, digest: &'static str, reference: &'static str) -> [Table; 2] {
    [
        table(
            "binary_keys",
            vec![col("id", Ty::Raw(key)).pk(), col("digest", Ty::Raw(digest))],
        )
        .without_rowid()
        .note(
            "Binary keys, as a UUID is often stored. The ids starting `fe` and `ff`\n\
             are not valid text, and one digest is empty.",
        ),
        table(
            "binary_refs",
            vec![
                col("id", Ty::Int).pk(),
                col("key_id", Ty::Raw(reference)).fk(refs("binary_keys")),
            ],
        ),
    ]
}

/// The rows of [`binary_tables`]; `q` quotes an identifier.
fn binary_tables_insert(q: &str) -> String {
    format!(
        "insert into {q}binary_keys{q} values\n\
    \x20   (X'00112233445566778899aabbccddeeff', X'00ff61'),\n\
    \x20   (X'a0eebc999c0b4ef8bb6d6bb9bd380a11', X''),\n\
    \x20   (X'c3289f0fa2b14d5e8f70615243342500', null),\n\
    \x20   (X'fefefefefefefefefefefefefefefe01', X'616263'),\n\
    \x20   (X'ffffffffffffffffffffffffffffff01', X'616263');\n\
insert into {q}binary_refs{q} values\n\
    \x20   (1, X'00112233445566778899aabbccddeeff'),\n\
    \x20   (2, X'00112233445566778899aabbccddeeff'),\n\
    \x20   (3, X'fefefefefefefefefefefefefefefe01'),\n\
    \x20   (4, X'ffffffffffffffffffffffffffffff01'),\n\
    \x20   (5, null);\n\n"
    )
}

/// The columns of `comparable_types` after its `id`: name, type, and the values
/// of its filled rows. Many hold a 1 or a 10, or text that reads as one, so
/// an answer shows how the engine converts. Text columns name their collation, since each server
/// version has its own default.
type Comparable = (&'static str, &'static str, [&'static str; 3]);

const MYSQL_COMPARABLE: &[Comparable] = &[
    ("tinyint_v", "tinyint", ["1", "2", "10"]),
    ("boolean_v", "boolean", ["false", "true", "true"]),
    ("int_v", "int", ["1", "2", "10"]),
    ("bigint_v", "bigint", ["1", "9007199254740993", "-7"]),
    (
        "unsigned_v",
        "bigint unsigned",
        ["1", "18446744073709551615", "10"],
    ),
    ("decimal_v", "decimal(10,2)", ["1.00", "2.50", "10.00"]),
    ("float_v", "float", ["1", "0.1", "1.5"]),
    ("double_v", "double", ["1", "0.1", "1.5"]),
    ("bit_v", "bit(8)", ["b'1'", "b'10'", "b'1010'"]),
    (
        "char_v",
        "char(4) character set utf8mb4 collate utf8mb4_unicode_ci",
        ["'1'", "'b'", "'10'"],
    ),
    (
        "varchar_v",
        "varchar(20) character set utf8mb4 collate utf8mb4_unicode_ci",
        ["'1'", "'B'", "' 1'"],
    ),
    (
        "binary_text_v",
        "varchar(20) character set utf8mb4 collate utf8mb4_bin",
        ["'01'", "'b'", "'B'"],
    ),
    (
        "general_text_v",
        "varchar(20) character set utf8mb4 collate utf8mb4_general_ci",
        ["'1abc'", "'b'", "'10'"],
    ),
    (
        "latin_v",
        "varchar(20) character set latin1 collate latin1_swedish_ci",
        ["'1'", "'b'", "'10'"],
    ),
    (
        "text_v",
        "text character set utf8mb4 collate utf8mb4_unicode_ci",
        ["'2016-01-01'", "'b'", "'10'"],
    ),
    (
        "fixed_bytes_v",
        "binary(2)",
        ["X'3100'", "X'62ff'", "X'3130'"],
    ),
    (
        "varbinary_v",
        "varbinary(20)",
        ["X'31'", "X'62'", "X'3130'"],
    ),
    ("blob_v", "blob", ["X'31'", "X'ff'", "X'3130'"]),
    (
        "enum_v",
        "enum('b','1','10') character set utf8mb4 collate utf8mb4_unicode_ci",
        ["'b'", "'1'", "'10'"],
    ),
    (
        "set_v",
        "set('1','b') character set utf8mb4 collate utf8mb4_unicode_ci",
        ["'1'", "'1,b'", "''"],
    ),
    (
        "date_v",
        "date",
        ["'2016-01-01'", "'2016-01-02'", "'1999-12-31'"],
    ),
    (
        "datetime_v",
        "datetime",
        [
            "'2016-01-01 00:00:00'",
            "'2016-01-01 10:30:00'",
            "'1999-12-31 23:59:59'",
        ],
    ),
    (
        "timestamp_v",
        "timestamp null",
        [
            "'2016-01-01 00:00:00'",
            "'2016-01-02 00:00:00'",
            "'1999-12-31 23:59:59'",
        ],
    ),
    (
        "time_v",
        "time",
        ["'00:00:01'", "'10:30:00'", "'-01:00:00'"],
    ),
    ("year_v", "year", ["2016", "2017", "1999"]),
    ("json_v", "json", ["'1'", "'{\"a\": 1, \"b\": 2}'", "'10'"]),
    (
        "json_reordered_v",
        "json",
        ["'1.0'", "'{\"b\": 2, \"a\": 1}'", "'0.5'"],
    ),
    (
        "point_v",
        "point",
        [
            "ST_GeomFromText('POINT(1 1)')",
            "ST_GeomFromText('POINT(2 2)')",
            "ST_GeomFromText('POINT(1 2)')",
        ],
    ),
];

/// `dialect::POSTGRES` creates the types named `comparable_*`.
const POSTGRES_COMPARABLE: &[Comparable] = &[
    ("smallint_v", "smallint", ["1", "2", "10"]),
    ("int_v", "integer", ["1", "2", "10"]),
    ("bigint_v", "bigint", ["1", "9007199254740993", "-7"]),
    ("numeric_v", "numeric(10,2)", ["1.00", "2.50", "10"]),
    ("real_v", "real", ["1", "0.1", "1.5"]),
    ("double_v", "double precision", ["1", "0.1", "'NaN'"]),
    ("money_v", "money", ["'1'", "'2.50'", "'10'"]),
    ("boolean_v", "boolean", ["false", "true", "true"]),
    ("char_v", "char(4)", ["'1'", "'b'", "'10'"]),
    ("varchar_v", "varchar(20)", ["'1'", "'B'", "' 1'"]),
    ("text_v", "text", ["'2016-01-01'", "'b'", "'10'"]),
    ("c_text_v", "text collate \"C\"", ["'01'", "'b'", "'B'"]),
    ("bytes_v", "bytea", ["'\\x31'", "'\\xff'", "'\\x3130'"]),
    ("enum_v", "comparable_label", ["'b'", "'1'", "'10'"]),
    (
        "date_v",
        "date",
        ["'2016-01-01'", "'2016-01-02'", "'infinity'"],
    ),
    (
        "timestamp_v",
        "timestamp",
        [
            "'2016-01-01'",
            "'2016-01-01 10:30'",
            "'1999-12-31 23:59:59'",
        ],
    ),
    (
        "timestamptz_v",
        "timestamptz",
        [
            "'2016-01-01 00:00+00'",
            "'2016-01-02 00:00+00'",
            "'1999-12-31 23:59:59+00'",
        ],
    ),
    ("time_v", "time", ["'00:00:01'", "'10:30'", "'23:59:59.5'"]),
    ("interval_v", "interval", ["'1 day'", "'24:00:00'", "'1'"]),
    (
        "uuid_v",
        "uuid",
        [
            "'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'",
            "'00000000-0000-0000-0000-000000000001'",
            "'ffffffff-ffff-ffff-ffff-ffffffffffff'",
        ],
    ),
    ("json_v", "json", ["'1'", "'{\"a\": 1, \"b\": 2}'", "'10'"]),
    (
        "jsonb_v",
        "jsonb",
        ["'1.0'", "'{\"b\": 2, \"a\": 1}'", "'\"b\"'"],
    ),
    ("int_array_v", "integer[]", ["'{1}'", "'{1,2}'", "'{10}'"]),
    ("range_v", "int4range", ["'[1,2)'", "'[1,10)'", "'empty'"]),
    ("bit_v", "bit(4)", ["'0001'", "'0010'", "'1010'"]),
    ("inet_v", "inet", ["'10.0.0.1'", "'10.0.0.1/8'", "'::1'"]),
    (
        "composite_v",
        "comparable_pair",
        ["'(1,b)'", "'(2,a)'", "'(10,)'"],
    ),
    ("domain_v", "comparable_amount", ["1.00", "2.50", "10"]),
    (
        "nested_domain_v",
        "comparable_price",
        ["1.00", "2.50", "10"],
    ),
    (
        "nested_enum_v",
        "comparable_nested_label",
        ["'b'", "'1'", "'10'"],
    ),
    (
        "nested_array_v",
        "comparable_nested_list",
        ["'{1}'", "'{1,2}'", "'{10}'"],
    ),
    (
        "domain_array_v",
        "comparable_amount[]",
        ["'{1.0}'", "'{1,2}'", "'{10}'"],
    ),
];

const SQLITE_COMPARABLE: &[Comparable] = &[
    ("integer_v", "INTEGER", ["1", "9007199254740993", "10"]),
    ("decimal_v", "DECIMAL(10,2)", ["1.00", "2.5", "'b'"]),
    ("real_v", "REAL", ["1", "0.1", "1.5"]),
    ("boolean_v", "BOOLEAN", ["0", "1", "1"]),
    ("text_v", "TEXT", ["'1'", "'b'", "'10'"]),
    ("varchar_v", "VARCHAR(20)", ["'01'", "'B'", "' 1'"]),
    ("nocase_v", "TEXT COLLATE NOCASE", ["'1'", "'B'", "'b'"]),
    (
        "uuid_v",
        "UUID",
        ["'1'", "'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'", "'10'"],
    ),
    (
        "date_v",
        "DATE",
        ["'2016-01-01'", "'2016-01-02'", "1451606400"],
    ),
    (
        "datetime_v",
        "DATETIME",
        [
            "'2016-01-01 00:00:00'",
            "'2016-01-02'",
            "'1999-12-31 23:59:59'",
        ],
    ),
    ("time_v", "TIME", ["'00:00:01'", "'10:30:00'", "'23:59'"]),
    ("blob_v", "BLOB", ["X'31'", "X'62'", "'b'"]),
    ("json_v", "JSON", ["'1'", "'{\"a\": 1}'", "'10'"]),
    ("untyped_v", "", ["1", "'b'", "'1'"]),
];

/// `comparable_types`, whose last row is all nulls.
fn comparable_table(types: &'static [Comparable]) -> Table {
    let mut columns = vec![col("id", Ty::Int).pk()];
    columns.extend(types.iter().map(|&(name, ty, ..)| col(name, Ty::Raw(ty))));
    table("comparable_types", columns).note(
        "A column of each common type, each compared with every other by\n\
         spec/fixtures/comparison-answers.json.",
    )
}

/// The rows of [`comparable_table`]; `q` quotes an identifier.
fn comparable_insert(types: &[Comparable], q: &str) -> String {
    let filled = (0..3).map(|row| types.iter().map(|t| t.2[row]).collect::<Vec<_>>());
    let rows: Vec<_> = filled
        .chain([vec!["null"; types.len()]])
        .zip(1..)
        .map(|(values, id)| format!("    ({id}, {})", values.join(", ")))
        .collect();
    format!(
        "insert into {q}comparable_types{q} values\n{};\n\n",
        rows.join(",\n")
    )
}

/// Tables of types only one engine has, and binary keys where the engine has
/// no built-in text form for bytes.
pub fn engine_tables(d: &Dialect) -> Vec<Table> {
    match d.engine {
        Engine::Mysql => {
            let mut tables = vec![
                table(
                    "mysql_types",
                    vec![
                        col("id", Ty::Int).pk(),
                        col("point_v", Ty::Raw("point")),
                        col("geometry_v", Ty::Raw("geometry")),
                        col("bit1_v", Ty::Raw("bit(1)")),
                        col("bit8_v", Ty::Raw("bit(8)")),
                        col("bit64_v", Ty::Raw("bit(64)")),
                    ],
                )
                .note(
                    "Types `CAST(… AS CHAR)` can't read: MariaDB refuses them or replaces\n\
             bytes, MySQL returns NULL. MariaDB 11.7+ and MySQL 9 also get a `vector_v`\n\
             column, added at load time so the seed still loads on older servers.",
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
                ),
            ];
            tables.extend(binary_tables("binary(16)", "varbinary(32)", "binary(16)"));
            tables.push(comparable_table(MYSQL_COMPARABLE));
            tables
        }
        Engine::Sqlite => {
            let mut tables = vec![table(
                "strict_types",
                vec![col("id", Ty::Int).pk(), col("any_v", Ty::Raw("ANY"))],
            )
            .strict()
            .note(
                "An `ANY` column of a `STRICT` table keeps each value's storage class,\n\
             with no affinity to convert a compared value.",
            )];
            tables.extend(binary_tables("BLOB", "VARBINARY(32)", "BINARY(16)"));
            tables.push(
                table(
                    "generated_columns",
                    vec![
                        col("name", Ty::Text).not_null(),
                        col(
                            "name_upper",
                            Ty::Raw("TEXT generated always as (upper(name)) virtual"),
                        ),
                        col(
                            "name_length",
                            Ty::Raw("INTEGER generated always as (length(name)) stored unique"),
                        )
                        .not_null(),
                        col("note", Ty::Text),
                        col("position", Ty::Int).not_null(),
                    ],
                )
                .note(
                    "Both kinds of generated column. There is no primary key, so rows page in\n\
                     the order of the unique `name_length`, not the order they are inserted in.",
                ),
            );
            tables.push(
                table(
                    "damaged_text",
                    vec![col("id", Ty::Int).pk(), col("note", Ty::Text).not_null()],
                )
                .note(
                    "SQLite stores a byte that is not valid UTF-8 in a text column. The rest of\n\
             the value must stay readable.",
                ),
            );
            tables.push(comparable_table(SQLITE_COMPARABLE));
            tables
        }
        Engine::Postgres => {
            let mut columns = vec![col("id", Ty::Int).pk()];
            columns.extend(BUILTIN_TYPES.map(|(name, ty, _)| col(name, Ty::Raw(ty))));
            vec![
                table("builtin_types", columns).note(
                    "A column of every built-in type that accepts input, and `xml[]`: each\n\
                     cell's text must filter back to its row (spec/protocol.md §5.4.2).",
                ),
                comparable_table(POSTGRES_COMPARABLE),
            ]
        }
    }
}

pub fn engine_tables_insert(d: &Dialect) -> String {
    match d.engine {
        Engine::Mysql => {
            "insert into `mysql_types` values\n\
    \x20   (1, ST_GeomFromText('POINT(1 2)', 4326), ST_GeomFromText('LINESTRING(0 0,1 1)'), b'1', b'101', ~0),\n\
    \x20   (2, ST_GeomFromText('POINT(3 4)'), null, b'0', b'10000001', b'10'),\n\
    \x20   (3, null, null, null, null, null);\n\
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
    \x20   (3, null, null);\n\n"
                .to_string()
                + &binary_tables_insert("`")
                + &comparable_insert(MYSQL_COMPARABLE, "`")
        }
        Engine::Sqlite => {
            "insert into strict_types values\n\
    \x20   (1, 1),\n\
    \x20   (2, '2'),\n\
    \x20   (3, 1.5),\n\
    \x20   (4, 'abc'),\n\
    \x20   (5, null);\n\n"
                .to_string()
                + &binary_tables_insert("")
                + &comparable_insert(SQLITE_COMPARABLE, "")
                + "insert into generated_columns (name, note, position) values\n\
    \x20   ('pear', null, 1),\n\
    \x20   ('fig', 'dried', 2),\n\
    \x20   ('banana', null, 3),\n\
    \x20   ('apple', 'red', 4);\n\
insert into damaged_text values\n\
    \x20   (1, 'café ok'),\n\
    \x20   (2, cast(X'636166E9206F6B' as text));\n\n\
-- A virtual table. The shadow tables that hold its index must not be listed.\n\
drop table if exists search_docs;\n\
create virtual table search_docs using fts5(title, body);\n\
insert into search_docs values\n\
    \x20   ('Returns', 'How to return an order'),\n\
    \x20   ('Shipping', 'When an order ships');\n\n"
        }
        Engine::Postgres => {
            let values = BUILTIN_TYPES.map(|(_, _, value)| value).join(", ");
            let nulls = ["null"; BUILTIN_TYPES.len()].join(", ");
            format!("insert into builtin_types values\n    (1, {values}),\n    (2, {nulls});\n\n")
                + &comparable_insert(POSTGRES_COMPARABLE, "")
        }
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
    const DOC1: &str = r#"{"status": "failed", "n": 10, "flag": true, "price": 1.50, "nested": {"k": "V"}, "arr": [{"user id": 42}], "a.b": "dot", "a b": "space", "*": "star", "ü": "umlaut", "kinds": {"five": 5, "ten": 10, "text": "5", "word": "abc", "yes": true, "no": false, "none": null, "list": [1], "object": {"a": 1}, "price": 1.50, "exponent": 1e2, "big": 12345678901234567890, "tenth": 0.1}}"#;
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
