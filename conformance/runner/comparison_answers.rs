//! Every column type compared with every other, and with values of each kind,
//! through the viewer, against what each
//! database itself answers: `spec/fixtures/comparison-answers.json`, recorded
//! by `tools/record-comparison-answers.py`.

use crate::backend::Backend;
use crate::common::TestServer;
use serde_json::{json, Value};

const ANSWERS: &str = include_str!("../../spec/fixtures/comparison-answers.json");

/// Requests in flight at once.
const PARALLEL: usize = 8;

/// One count request, what it asks, and its position in the fixture:
/// `(group, column, index)`.
struct Question {
    path: &'static str,
    query: Vec<(&'static str, String)>,
    what: String,
    at: (&'static str, String, usize),
}

fn questions(engine: &Value, ops: &[&str]) -> Vec<Question> {
    let table = engine["table"].as_str().unwrap();
    let columns: Vec<&str> = strings(&engine["columns"]);
    let mut out = Vec::new();
    for a in &columns {
        for (i, b) in columns.iter().enumerate() {
            let filter = json!([{"column": a, "op": "=", "value_column": {"column": b}}]);
            out.push(Question {
                path: "/api/tables/count",
                query: vec![("table", table.into()), ("filter", filter.to_string())],
                what: format!("{a} = {b}"),
                at: ("equals", a.to_string(), i),
            });
        }
        for (v, value) in engine["values"].as_array().unwrap().iter().enumerate() {
            for (i, op) in ops.iter().enumerate() {
                let filter = json!([{"column": a, "op": op, "value": value}]);
                out.push(Question {
                    path: "/api/tables/count",
                    query: vec![("table", table.into()), ("filter", filter.to_string())],
                    what: format!("{a} {op} {value}"),
                    at: ("with_a_value", a.to_string(), v * ops.len() + i),
                });
            }
        }
        for (i, op) in ops.iter().enumerate() {
            let join = json!({"table": table, "joins": [{"type": "inner", "table": table,
                "on": [{"left": {"join": 0, "column": a}, "op": op, "right": a}]}]});
            out.push(Question {
                path: "/api/tables/join/count",
                query: vec![("join", join.to_string())],
                what: format!("join on {a} {op} {a}"),
                at: ("joined_to_itself", a.to_string(), i),
            });
        }
    }
    out
}

fn strings(list: &Value) -> Vec<&str> {
    list.as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect()
}

/// P5.11-DATABASE-DECIDES, P5.4.2-VALUE-COLUMN and P5.4.2-TYPED-VALUES: any two
/// columns compare, and any column with any value, and the viewer finds the rows
/// the database finds. Where the database refuses, so does the viewer, with a
/// 400 `query_failed`. A `?` answer depends on the server's version or the
/// port's driver, so there only another error fails.
#[tokio::test]
async fn columns_compare_as_the_database_compares_them() {
    let srv = TestServer::spawn().await;
    let file: Value = serde_json::from_str(ANSWERS).unwrap();
    let ops = strings(&file["operators"]);
    // MySQL and MariaDB load one seed but answer differently, and the protocol
    // reports both as `mysql`, so the target must match either one in full.
    let engines: &[&str] = match Backend::current() {
        Backend::Postgres => &["postgres"],
        Backend::Mysql => &["mysql", "mariadb"],
        Backend::Sqlite => &["sqlite"],
    };
    let asked = questions(&file["engines"][engines[0]], &ops);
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
                let (group, column, i) = &q.at;
                let row = file["engines"][engine][group][column].as_str().unwrap();
                let want = row.chars().nth(*i).unwrap();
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
    let file: Value = serde_json::from_str(ANSWERS).unwrap();
    let at = strings(&file["operators"]).iter().position(|o| *o == op);
    let answers = &file["engines"]["postgres"]["joined_to_itself"][column];
    answers.as_str().unwrap().chars().nth(at.unwrap()) != Some('x')
}
