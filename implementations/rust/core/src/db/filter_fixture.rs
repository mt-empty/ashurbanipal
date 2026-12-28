//! Runner over the cases in `spec/fixtures/filter-builder/` (schema:
//! `spec/fixtures/README.md`), shared by each backend's test module.

use serde_json::Value;

use super::catalog_fixture::{self, Engine};
use super::{DbError, NotAllowedDetail};
use crate::filter;
use crate::join;

const FOLDER: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../spec/fixtures/filter-builder"
);

/// `(where clause, values)`, or the rejection's kind. Structural kinds all
/// fail the parse before any schema access, so they compare as one.
type Outcome = Result<(String, Vec<join::BoundValue>), String>;

const STRUCTURAL: &str = "structural";

fn kind(kind: &str) -> String {
    match kind {
        "unknown_column" => kind.to_string(),
        _ => STRUCTURAL.to_string(),
    }
}

fn run_case(engine: &Engine, table: &join::TableMeta, case: &Value) -> Outcome {
    let raw = match (case.get("raw"), case.get("conditions")) {
        (Some(raw), None) => raw.as_str().unwrap().to_string(),
        (None, Some(conditions)) => conditions.to_string(),
        _ => panic!(
            "case {}: needs exactly one of raw and conditions",
            case["name"]
        ),
    };
    let conditions = filter::parse(&raw).map_err(|_| STRUCTURAL.to_string())?;
    match join::table_where_clause(&conditions, table, engine.dialect, join::PAGE_FIRST_PARAM) {
        Ok(built) => Ok(built),
        Err(DbError::NotAllowed(NotAllowedDetail { kind, .. })) => Err(kind.code().to_string()),
        Err(other) => panic!("case {}: unexpected error {other:?}", case["name"]),
    }
}

fn expected(case: &Value, engine: &str) -> Option<Outcome> {
    let e = match (case.get("expect_error"), case.get("expect")) {
        (Some(k), None) => return Some(Err(kind(k.as_str().unwrap()))),
        (None, Some(expect)) => expect.get(engine)?,
        _ => panic!(
            "case {}: needs exactly one of expect and expect_error",
            case["name"]
        ),
    };
    let values = catalog_fixture::bound_values(&e["values"]);
    let clause = match e["where"].as_str().unwrap() {
        "" => String::new(),
        fragment => format!(" where {fragment}"),
    };
    Some(Ok((clause, values)))
}

/// The cases of every file in the folder, so none is left out.
fn cases() -> Vec<Value> {
    let mut cases = Vec::new();
    for entry in std::fs::read_dir(FOLDER).unwrap() {
        let text = std::fs::read_to_string(entry.unwrap().path()).unwrap();
        let mut file: Value = serde_json::from_str(&text).unwrap();
        cases.append(file["cases"].as_array_mut().unwrap());
    }
    cases
}

pub(crate) fn run(engine: &Engine) {
    let catalog = catalog_fixture::catalog(engine);
    let tables = catalog_fixture::tables(engine, &catalog);
    let schema = catalog["default_schema"].as_str().unwrap();
    let mut failures = Vec::new();
    let mut ran = 0;
    for case in &cases() {
        let name = case["name"].as_str().unwrap();
        let Some(want) = expected(case, engine.name) else {
            continue;
        };
        let key = format!("{schema}.{}", case["table"].as_str().unwrap());
        let table = tables
            .get(&key)
            .unwrap_or_else(|| panic!("case {name}: no {key} in the {} catalog", engine.name));
        let actual = run_case(engine, table, case);
        ran += 1;
        if actual != want {
            failures.push(format!("case {name}:\n  want {want:?}\n  got  {actual:?}"));
        }
    }
    assert!(ran > 0, "no cases ran for {}", engine.name);
    assert!(
        failures.is_empty(),
        "{} of {ran} {} filter fixture cases failed:\n{}",
        failures.len(),
        engine.name,
        failures.join("\n")
    );
}
