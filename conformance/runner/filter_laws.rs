//! Rules every database keeps, checked on random filters. They need no expected
//! answer: the viewer's answer to one filter is checked against its answers to
//! others. The columns come from the seed, and the conditions from
//! `spec/fixtures/comparison-answers.json`.
//!
//! The seed of the random numbers is fixed, so a run repeats. Another one asks
//! other filters: `FILTER_LAWS_SEED=7 mise run conformance:test filter_laws`.

use std::collections::BTreeSet;

use serde_json::{json, Value};

use crate::assert::ok_or_query_failed;
use crate::backend::Backend;
use crate::common::TestServer;
use crate::comparison_answers::{with, ANSWERS};
use crate::filter_dsl::fetch;

const TABLES: [&str; 2] = ["comparable_types", "json_docs"];
const LEAVES: usize = 60;
/// Enough for [`LEAVES`] even where the database refuses most conditions.
const MOST_ATTEMPTS: usize = 40 * LEAVES;
const FILTERS: usize = 250;
/// The largest random filter, inside the limits of 10 conditions and 3 levels of
/// groups (`spec/protocol.md` §5.4.2).
const MOST_CONDITIONS: usize = 7;
const DEEPEST: usize = 3;

/// The ids of the rows a filter finds.
type Ids = BTreeSet<String>;

/// SplitMix64, so the suite needs no crate for it.
struct Random(u64);

impl Random {
    fn seeded() -> Random {
        let seed = std::env::var("FILTER_LAWS_SEED").map_or(87, |s| s.parse().unwrap());
        println!("FILTER_LAWS_SEED={seed}");
        Random(seed)
    }

    fn below(&mut self, n: usize) -> usize {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        ((z ^ (z >> 31)) % n as u64) as usize
    }

    fn one_in(&mut self, n: usize) -> bool {
        self.below(n) == 0
    }

    fn pick<'a, T>(&mut self, from: &'a [T]) -> &'a T {
        &from[self.below(from.len())]
    }
}

/// The ids `filter` finds, or `None` where the database refuses it.
async fn ids(srv: &TestServer, table: &str, filter: &Value) -> Option<Ids> {
    let filter = filter.to_string();
    let body = ok_or_query_failed(fetch(srv, table, &filter).await, &filter).await?;
    let rows = body["rows"].as_array().unwrap();
    Some(
        rows.iter()
            .map(|r| r["id"].as_str().unwrap().to_string())
            .collect(),
    )
}

/// What a condition can be asked of: a column, or a value in a document. With
/// its §5.4.1 `class`.
async fn subjects(srv: &TestServer, table: &str) -> Vec<(Value, String)> {
    let body: Value = fetch(srv, table, "").await.json().await.unwrap();
    let columns = body["columns"].as_array().unwrap().iter();
    let mut out: Vec<(Value, String)> = columns
        .filter(|c| c["name"] != "id")
        .map(|c| {
            (
                json!({"column": c["name"]}),
                c["class"].as_str().unwrap_or("").into(),
            )
        })
        .collect();
    if table == "json_docs" {
        for path in [
            json!(["n"]),
            json!(["status"]),
            json!(["flag"]),
            json!(["nested", "k"]),
        ] {
            out.push((json!({"column": "doc", "path": path}), "path".into()));
        }
    }
    out
}

/// The recorded conditions, without `not`: a rule adds its own.
fn conditions(table: &str) -> Vec<Value> {
    let list = if table == "json_docs" {
        "json_conditions"
    } else {
        "conditions"
    };
    let all = ANSWERS[list].as_array().unwrap().iter();
    all.filter(|c| c.get("not").is_none()).cloned().collect()
}

// ==================== AND, OR, NOT and groups ====================

/// A condition with the rows where it is true and those where it is false. It is
/// NULL for every other row.
struct Leaf {
    condition: Value,
    answer: Answer,
}

#[derive(Clone)]
struct Answer {
    yes: Ids,
    no: Ids,
}

#[derive(Clone)]
struct Term {
    or: bool,
    not: bool,
    node: Node,
}

#[derive(Clone)]
enum Node {
    Leaf(usize),
    Group(Vec<Term>),
}

/// Random conditions, each with a check of its `not`: both are refused or neither
/// is, they share no row, and for `IS NULL` they find every row between them.
async fn leaves(srv: &TestServer, table: &str, random: &mut Random) -> Vec<Leaf> {
    let (subjects, conditions) = (subjects(srv, table).await, conditions(table));
    let every_row = ids(srv, table, &json!([])).await.unwrap();
    let mut out = Vec::new();
    for _ in 0..MOST_ATTEMPTS {
        if out.len() == LEAVES {
            return out;
        }
        let (subject, _) = random.pick(&subjects);
        let mut condition = with(random.pick(&conditions), subject.clone());
        if subject.get("path").is_none() && random.one_in(5) {
            let (other, _) = random.pick(&subjects);
            let op = random.pick(&["=", "!=", "<", "<=", ">", ">="]);
            condition = json!({"column": subject["column"], "op": op, "value_column": {"column": other["column"]}});
        }
        let not = with(&condition, json!({"not": true}));
        let yes = ids(srv, table, &json!([condition])).await;
        let no = ids(srv, table, &json!([not])).await;
        assert_eq!(
            yes.is_none(),
            no.is_none(),
            "{table}: {condition} or its `not` is refused, and the other is not"
        );
        if let (Some(yes), Some(no)) = (yes, no) {
            let both: Vec<_> = yes.intersection(&no).collect();
            assert!(
                both.is_empty(),
                "{table}: {condition} and its `not` both find {both:?}"
            );
            if condition["op"].as_str().unwrap().ends_with("NULL") {
                assert_eq!(&yes | &no, every_row, "{table}: {condition} and its `not`");
            }
            let answer = Answer { yes, no };
            out.push(Leaf { condition, answer });
        }
    }
    panic!(
        "{table}: only {} of {MOST_ATTEMPTS} conditions ran",
        out.len()
    );
}

fn random_filter(random: &mut Random, mut conditions: usize, depth: usize) -> Vec<Term> {
    let mut terms = Vec::new();
    while conditions > 0 {
        let held = if depth < DEEPEST && random.one_in(3) {
            1 + random.below(conditions)
        } else {
            0
        };
        let node = match held {
            0 => Node::Leaf(random.below(LEAVES)),
            n => Node::Group(random_filter(random, n, depth + 1)),
        };
        conditions -= held.max(1);
        terms.push(Term {
            or: random.one_in(2),
            not: random.one_in(4),
            node,
        });
    }
    terms
}

/// `terms` as SQL reads them, AND before OR.
fn expected(terms: &[Term], leaves: &[Leaf]) -> Answer {
    let mut between_ors: Vec<Answer> = Vec::new();
    for term in terms {
        let mut answer = match &term.node {
            Node::Leaf(i) => leaves[*i].answer.clone(),
            Node::Group(terms) => expected(terms, leaves),
        };
        if term.not {
            std::mem::swap(&mut answer.yes, &mut answer.no);
        }
        match between_ors.last_mut() {
            Some(last) if !term.or => {
                last.yes = &last.yes & &answer.yes;
                last.no = &last.no | &answer.no;
            }
            _ => between_ors.push(answer),
        }
    }
    let either = |a: Answer, b: Answer| Answer {
        yes: &a.yes | &b.yes,
        no: &a.no & &b.no,
    };
    between_ors.into_iter().reduce(either).unwrap()
}

fn wire(terms: &[Term], leaves: &[Leaf]) -> Value {
    let item = |(i, term): (usize, &Term)| {
        let mut item = match &term.node {
            Node::Leaf(i) => leaves[*i].condition.clone(),
            Node::Group(terms) => json!({"group": wire(terms, leaves)}),
        };
        if i > 0 {
            item["logic"] = json!(if term.or { "OR" } else { "AND" });
        }
        if term.not {
            item["not"] = json!(true);
        }
        item
    };
    terms.iter().enumerate().map(item).collect()
}

/// `terms` with one condition or group taken out, in every way.
fn smaller(terms: &[Term]) -> Vec<Vec<Term>> {
    let mut out = Vec::new();
    for (i, term) in terms.iter().enumerate() {
        if terms.len() > 1 {
            out.push([&terms[..i], &terms[i + 1..]].concat());
        }
        if let Node::Group(inner) = &term.node {
            for inner in smaller(inner) {
                let mut with_less = terms.to_vec();
                with_less[i].node = Node::Group(inner);
                out.push(with_less);
            }
        }
    }
    out
}

/// P5.4.2-GROUP, P5.4.2-LOGIC-RULES: a filter of conditions joined by `AND` and `OR`,
/// negated and grouped finds the rows that SQL's three-valued logic gives from
/// what each condition finds alone.
#[tokio::test]
async fn combined_conditions_find_what_each_finds_alone() {
    let srv = TestServer::spawn().await;
    let mut random = Random::seeded();
    for table in TABLES {
        let leaves = leaves(&srv, table, &mut random).await;
        for _ in 0..FILTERS {
            let size = 2 + random.below(MOST_CONDITIONS - 1);
            let mut terms = random_filter(&mut random, size, 0);
            let mut wrong = differs(&srv, table, &terms, &leaves).await;
            // A shorter filter that is still wrong says more.
            'shrink: while wrong.is_some() {
                for fewer in smaller(&terms) {
                    if let Some(found) = differs(&srv, table, &fewer, &leaves).await {
                        (terms, wrong) = (fewer, Some(found));
                        continue 'shrink;
                    }
                }
                break;
            }
            if let Some(found) = wrong {
                panic!(
                    "{table}: {} finds {found:?}, want {:?}",
                    wire(&terms, &leaves),
                    expected(&terms, &leaves).yes
                );
            }
        }
    }
}

/// What the viewer finds, where that is not what [`expected`] says.
async fn differs(
    srv: &TestServer,
    table: &str,
    terms: &[Term],
    leaves: &[Leaf],
) -> Option<Option<Ids>> {
    let found = ids(srv, table, &wire(terms, leaves)).await;
    (found.as_ref() != Some(&expected(terms, leaves).yes)).then_some(found)
}

// ==================== one condition said in two ways ====================

/// P5.4.2-BETWEEN: `x BETWEEN a AND b` finds what `x >= a AND x <= b` finds.
/// P5.4.2-IN: `x IN (a, b)` finds what `x = a OR x = b` finds.
/// Each is refused where the other is. The values are of one kind: a list of
/// several is the database's own to read.
#[tokio::test]
async fn between_and_in_find_what_single_comparisons_find() {
    let srv = TestServer::spawn().await;
    let mut random = Random::seeded();
    let mut wrong = Vec::new();
    for table in TABLES {
        let subjects = subjects(&srv, table).await;
        let kinds = values_by_kind(table);
        let holding = |mark| -> Vec<Value> {
            let texts = kinds[0].iter();
            texts
                .filter(|v| v.as_str().unwrap().contains(mark))
                .cloned()
                .collect()
        };
        let (dates, times) = (holding("-"), holding(":"));
        for _ in 0..FILTERS {
            let (subject, class) = random.pick(&subjects);
            // MySQL reads a value that is no date or time another way in a list or a
            // range than alone, so a column of those gets readable ones.
            let values = match class.as_str() {
                "temporal" if Backend::current() == Backend::Mysql => &dates,
                "time" if Backend::current() == Backend::Mysql => &times,
                _ => random.pick(&kinds),
            };
            let pair = [random.pick(values), random.pick(values)];
            let (short, logic, ops) = match random.one_in(2) {
                true => ("BETWEEN", "AND", [">=", "<="]),
                false => ("IN", "OR", ["=", "="]),
            };
            let short = json!([with(&json!({"op": short, "value": pair}), subject.clone())]);
            let first = with(&json!({"op": ops[0], "value": pair[0]}), subject.clone());
            let second = json!({"logic": logic, "op": ops[1], "value": pair[1]});
            let long = json!([first, with(&second, subject.clone())]);
            let (got, want) = (
                ids(&srv, table, &short).await,
                ids(&srv, table, &long).await,
            );
            if got != want {
                wrong.push(format!(
                    "{table}: {short} finds {got:?}, {long} finds {want:?}"
                ));
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// The values the recorded conditions compare with, in a list for each kind.
fn values_by_kind(table: &str) -> [Vec<Value>; 3] {
    let mut kinds = [vec![], vec![], vec![json!(true), json!(false)]];
    for condition in conditions(table) {
        let value = &condition["value"];
        let values = value.as_array().cloned().unwrap_or(vec![value.clone()]);
        for value in values {
            let kind = if value.is_string() { 0 } else { 1 };
            if (value.is_string() || value.is_object()) && !kinds[kind].contains(&value) {
                kinds[kind].push(value);
            }
        }
    }
    kinds
}
