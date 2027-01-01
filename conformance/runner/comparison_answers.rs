//! Every column type compared with every other, and with every condition a
//! filter can hold, through the viewer, against what each database itself
//! answers: `spec/fixtures/comparison-answers.json`, recorded by
//! `mise run conformance:record-answers`.

use crate::backend::Backend;
use crate::common::TestServer;
use crate::join::joined_to_itself;
use serde_json::{json, Value};
use std::sync::LazyLock;

pub(crate) static ANSWERS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../spec/fixtures/comparison-answers.json")).unwrap()
});

/// Requests in flight at once.
const PARALLEL: usize = 8;

/// One count request, what it asks, and its answer's place in an engine's
/// part of the fixture: a JSON pointer to a string, and an index in it.
struct Question {
    path: &'static str,
    query: Vec<(&'static str, String)>,
    what: String,
    at: (String, usize),
}

fn questions(engine: &str) -> Vec<Question> {
    let ops = strings(&ANSWERS["operators"]);
    let engine = &ANSWERS["engines"][engine];
    let mut out = Vec::new();
    for (table, answers) in engine["tables"].as_object().unwrap() {
        let columns = strings(&answers["columns"]);
        for a in &columns {
            let place = |group: &str| format!("/tables/{table}/{group}/{a}");
            for (i, b) in columns.iter().enumerate() {
                let filter = json!([{"column": a, "op": "=", "value_column": {"column": b}}]);
                out.push(count(table, filter, place("equals"), i));
            }
            for (i, op) in ops.iter().enumerate() {
                out.push(Question {
                    path: "/api/tables/join/count",
                    what: format!("join {table} on {a} {op} {a}"),
                    query: vec![("join", joined_to_itself(table, a, op, a).to_string())],
                    at: (place("joined_to_itself"), i),
                });
            }
            // A column's answers stop where the table is asked no more conditions.
            let asked = answers["with_a_value"][a].as_str().unwrap().len();
            let conditions = ANSWERS["conditions"].as_array().unwrap();
            for (i, condition) in conditions.iter().take(asked).enumerate() {
                let filter = json!([with(condition, json!({"column": a}))]);
                out.push(count(table, filter, place("with_a_value"), i));
            }
        }
    }
    for kind in engine["json_kinds"].as_object().unwrap().keys() {
        let conditions = ANSWERS["json_conditions"].as_array().unwrap();
        for (i, condition) in conditions.iter().enumerate() {
            let at = json!({"logic": "AND", "column": "doc", "path": ["kinds", kind]});
            let first = json!({"column": "id", "op": "=", "value": {"number": "1"}});
            let filter = json!([first, with(condition, at)]);
            out.push(count("json_docs", filter, format!("/json_kinds/{kind}"), i));
        }
    }
    out
}

fn count(table: &str, filter: Value, place: String, index: usize) -> Question {
    Question {
        path: "/api/tables/count",
        what: format!("{table}: {filter}"),
        query: vec![("table", table.into()), ("filter", filter.to_string())],
        at: (place, index),
    }
}

/// `condition` with the column it is asked of.
pub(crate) fn with(condition: &Value, column: Value) -> Value {
    let mut out = condition.clone();
    let column = column.as_object().unwrap().clone();
    out.as_object_mut().unwrap().extend(column);
    out
}

fn strings(list: &Value) -> Vec<&str> {
    list.as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect()
}

/// P5.11-DATABASE-DECIDES, P5.4.2-VALUE-COLUMN, P5.4.2-TYPED-VALUES and
/// P5.4.2-PATH-VALUE: any two columns compare, and any column and any JSON value
/// takes every operator with every kind of value, and the viewer finds the rows
/// the database finds. Where the database refuses, so does the viewer, with a
/// 400 `query_failed`. A `?` answer depends on the server's version or the
/// port's driver, so there only another error fails.
#[tokio::test]
async fn columns_compare_as_the_database_compares_them() {
    let srv = TestServer::spawn().await;
    // The protocol reports MySQL and MariaDB both as `mysql`, and MySQL answers
    // some conditions another way when a driver writes the values into the SQL
    // text. The target must match one of the three in full.
    let engines: &[&str] = match Backend::current() {
        Backend::Postgres => &["postgres"],
        Backend::Mysql => &["mysql", "mysql_values_in_sql", "mariadb"],
        Backend::Sqlite => &["sqlite"],
    };
    let asked = questions(engines[0]);
    assert!(!asked.is_empty());

    let mut waiting = asked.iter().enumerate();
    let mut running = tokio::task::JoinSet::new();
    let mut found = vec!['?'; asked.len()];
    loop {
        while running.len() < PARALLEL {
            let Some((i, q)) = waiting.next() else { break };
            let request = srv.client().get(srv.url(q.path)).query(&q.query);
            running.spawn(async move { (i, answer(request).await) });
        }
        let Some(done) = running.join_next().await else {
            break;
        };
        let (i, shown) = done.unwrap();
        found[i] = shown;
    }

    let mismatches = |engine: &str| -> Vec<String> {
        asked
            .iter()
            .zip(&found)
            .filter_map(|(q, got)| {
                let (place, i) = &q.at;
                let row = ANSWERS["engines"][engine].pointer(place).unwrap();
                let want = row.as_str().unwrap().chars().nth(*i).unwrap();
                (*got == '!' || want != '?' && *got != want)
                    .then(|| format!("{}: want {want}, got {got}", q.what))
            })
            .collect()
    };
    let (engine, wrong) = engines
        .iter()
        .map(|e| (e, mismatches(e)))
        .min_by_key(|(_, wrong)| wrong.len())
        .unwrap();
    assert!(
        wrong.is_empty(),
        "{} of {} comparisons differ from {engine}'s own answer (`x` is a refusal, `!` any other error):\n{}",
        wrong.len(),
        asked.len(),
        wrong.join("\n")
    );
}

/// P5.4.2-TYPED-VALUES: a filter's answer does not depend on the ones before it.
/// A driver can reuse a prepared statement for `text_v >= 10` and then
/// `text_v >= '10'`, and MySQL keeps comparing numbers once it has.
#[tokio::test]
async fn a_number_and_the_same_text_do_not_change_each_others_answer() {
    let srv = TestServer::spawn().await;
    let ask = |value: Value| {
        let filter = json!([{"column": "text_v", "op": ">=", "value": value}]);
        let query = [
            ("table", "comparable_types".into()),
            ("filter", filter.to_string()),
        ];
        answer(srv.client().get(srv.url("/api/tables/count")).query(&query))
    };
    // On a new server, so no number has been compared yet.
    let text = ask(json!("10")).await;
    let number = ask(json!({"number": "10"})).await;
    // More rounds than a server's pool has connections.
    for round in 0..12 {
        assert_eq!(
            ask(json!({"number": "10"})).await,
            number,
            "10, round {round}"
        );
        assert_eq!(ask(json!("10")).await, text, "'10', round {round}");
    }
}

/// P5.4.2-TYPED-VALUES: a list of dates the database can't read finds no row,
/// whatever list was asked before it. MySQL 9.7 keeps the dates of a prepared
/// statement's last run in their place.
#[tokio::test]
async fn unreadable_dates_do_not_find_the_rows_of_the_list_before() {
    let srv = TestServer::spawn().await;
    let ask_with = |column: &str, dates: Value, not: bool| {
        let filter = json!([{"column": column, "op": "IN", "value": dates, "not": not}]);
        let query = [
            ("table", "comparable_types".into()),
            ("filter", filter.to_string()),
        ];
        answer(srv.client().get(srv.url("/api/tables/count")).query(&query))
    };
    let ask = |dates| ask_with("date_v", dates, false);
    // More rounds than a server's pool has connections. The old dates show up only
    // where the first list has run before, so it runs on every connection first.
    for _ in 0..12 {
        assert_eq!(ask(json!(["2016-01-01", "2016-01-02"])).await, '2');
    }
    for round in 0..12 {
        let found = ask(json!(["junk", "10:30:00"])).await;
        assert!(matches!(found, '0' | 'x'), "round {round} found {found}");
    }
    // MySQL runs a list of bad dates, though it can refuse an `=` with one of them.
    if Backend::current() == Backend::Mysql {
        assert_eq!(ask(json!(["2016-01-01", "junk"])).await, '1');
        assert_eq!(ask(json!(["junk", "other"])).await, '0');
        // The bad date is not NULL, so the `NOT` finds the other two rows.
        for column in ["date_v", "datetime_v", "timestamp_v"] {
            let dates = json!(["2016-01-01", "junk"]);
            assert_eq!(ask_with(column, dates, true).await, '2', "{column}");
        }
    }
}

/// The count as the fixture writes it: a digit, `x` for a refusal, or `!`.
async fn answer(request: reqwest::RequestBuilder) -> char {
    let resp = request.send().await.unwrap();
    let status = resp.status().as_u16();
    let body: Value = resp.json().await.unwrap();
    match (status, body["count"].as_u64(), body["code"].as_str()) {
        (200, Some(n @ 0..=9), _) => char::from_digit(n as u32, 10).unwrap(),
        (400, _, Some("query_failed")) => 'x',
        _ => '!',
    }
}

/// Whether Postgres itself has the operator for a `builtin_types` column.
pub(crate) fn postgres_has_operator(column: &str, op: &str) -> bool {
    let at = strings(&ANSWERS["operators"]).iter().position(|o| *o == op);
    let answers =
        &ANSWERS["engines"]["postgres"]["tables"]["builtin_types"]["joined_to_itself"][column];
    answers.as_str().unwrap().chars().nth(at.unwrap()) != Some('x')
}
