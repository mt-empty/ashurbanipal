//! Generates every conformance seed: `conformance/seed/seed.sql` (Postgres,
//! also `.devcontainer/db/init/01-seed.sql`), `seed.mysql.sql` and
//! `seed.sqlite.sql`. A standalone dev-only tool, so `fake` never touches
//! the library's own dependency tree.
//!
//! ```sh
//! mise run conformance:seed-gen      # writes all four files
//! cargo run -- mysql                 # one dialect to stdout (default: postgres)
//! ```
//!
//! One table model (`model`), one dataset (`data`), one renderer
//! (`render`); `dialect` holds what differs per engine. Deterministic: a
//! fixed RNG seed, so regenerating without source changes is byte-identical.
//!
//! To add an engine: add a `Dialect` value and its arms in `Dialect::ty`
//! and the literal functions, add its `typed_samples` edge values in
//! `fixtures`, and add it to `main` and `tools/check-seed-sync.sh`.

mod data;
mod dialect;
mod fixtures;
mod model;
mod render;
mod value;

fn main() {
    let name = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "postgres".to_string());
    let d = match name.as_str() {
        "postgres" => &dialect::POSTGRES,
        "mysql" => &dialect::MYSQL,
        "sqlite" => &dialect::SQLITE,
        other => {
            eprintln!("unknown dialect {other:?} (expected postgres, mysql or sqlite)");
            std::process::exit(1);
        }
    };
    print!("{}", render::seed(d));
}
