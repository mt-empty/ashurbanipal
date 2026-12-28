//! Ashurbanipal conformance kit — behavior conformance (`docs/design.md`
//! §4.2 layer 3): golden fixtures replayed over seeded, known data. See
//! `conformance/runner/COVERAGE.md` for the requirement-ID → test mapping,
//! and `common.rs`'s module docs for the spawned-vs-external target
//! selection.

mod assert;
mod backend;
mod common;
mod common_values;
mod comparison_answers;
mod count;
mod engine_types;
mod filter_dsl;
mod filter_laws;
mod foreign_keys;
mod host_allow_list;
mod html_and_siblings;
mod join;
mod json_path;
mod labelled_siblings;
mod protocol;
mod referenced_by;
mod schemas;
mod sources;
mod structure;
mod table_data;
mod tables;
mod two_source;
mod value_counts;
