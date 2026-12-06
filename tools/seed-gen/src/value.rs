//! A generated cell, rendered as a SQL literal per dialect.

use uuid::Uuid;

use crate::dialect::Dialect;

pub enum V {
    Null,
    Uuid(Uuid),
    Int(i64),
    /// A decimal already formatted to its scale, e.g. `12.50`.
    Num(String),
    Bool(bool),
    Text(String),
    Jsonb(String),
    TextArray(Vec<&'static str>),
    Inet(String),
    Bytes(Vec<u8>),
    TsMinusMins(u32),
    TsMinusDays(u32),
    DateMinusDays(u32),
}

impl V {
    pub fn text(s: impl Into<String>) -> V {
        V::Text(s.into())
    }

    pub fn opt<T>(o: Option<T>, f: impl FnOnce(T) -> V) -> V {
        o.map(f).unwrap_or(V::Null)
    }

    pub fn sql(&self, d: &Dialect) -> String {
        match self {
            V::Null => "NULL".into(),
            V::Uuid(id) => d.uuid(*id),
            V::Int(n) => n.to_string(),
            V::Num(s) => s.clone(),
            V::Bool(b) => d.bool(*b),
            V::Text(s) => d.text(s),
            V::Jsonb(s) => d.jsonb(s),
            V::TextArray(items) => d.text_array(items),
            V::Inet(ip) => d.inet(ip),
            V::Bytes(b) => d.bytes(b),
            V::TsMinusMins(m) => d.ts_minus_mins(*m),
            V::TsMinusDays(n) => d.ts_minus_days(*n),
            V::DateMinusDays(n) => d.date_minus_days(*n),
        }
    }
}

/// One table's generated rows, in insert order.
pub struct Rows {
    pub schema: Option<&'static str>,
    pub table: &'static str,
    /// The identity column, whose value is the row's 1-based position.
    pub identity: Option<&'static str>,
    pub columns: &'static [&'static str],
    pub rows: Vec<Vec<V>>,
}
