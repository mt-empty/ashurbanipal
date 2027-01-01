//! Validates filter JSON ASTs (`spec/protocol.md` §5.4.2); DSL text parsing
//! remains frontend-only (`spec/filter-dsl.md`).

pub const MAX_CONDITIONS: usize = 10;
/// How deep a group may sit, the top-level array being depth 0.
pub const MAX_GROUP_DEPTH: usize = 3;
pub const MAX_IN_ITEMS: usize = 1000;
pub const MAX_PATH_STEPS: usize = 8;
pub const MAX_PATH_KEY_BYTES: usize = 255;
pub const MAX_PATH_INDEX: u32 = i32::MAX as u32;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
pub enum Logic {
    #[serde(rename = "AND")]
    And,
    #[serde(rename = "OR")]
    Or,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
pub enum FilterOp {
    #[serde(rename = "=")]
    Eq,
    #[serde(rename = "!=")]
    Ne,
    #[serde(rename = ">")]
    Gt,
    #[serde(rename = "<")]
    Lt,
    #[serde(rename = ">=")]
    Ge,
    #[serde(rename = "<=")]
    Le,
    #[serde(rename = "LIKE")]
    Like,
    #[serde(rename = "ILIKE")]
    Ilike,
    #[serde(rename = "IN")]
    In,
    #[serde(rename = "BETWEEN")]
    Between,
    #[serde(rename = "IS NULL")]
    IsNull,
    #[serde(rename = "IS NOT NULL")]
    IsNotNull,
}

impl FilterOp {
    pub fn takes_value(self) -> bool {
        !matches!(self, Self::IsNull | Self::IsNotNull)
    }

    /// The ops whose value is a pattern, which is always bound as text.
    pub fn is_pattern(self) -> bool {
        matches!(self, Self::Like | Self::Ilike)
    }

    /// The ops that may compare with a `value_column`.
    pub fn is_comparison(self) -> bool {
        matches!(
            self,
            Self::Eq | Self::Ne | Self::Gt | Self::Lt | Self::Ge | Self::Le
        )
    }

    pub fn as_wire(self) -> &'static str {
        match self {
            Self::Eq => "=",
            Self::Ne => "!=",
            Self::Gt => ">",
            Self::Lt => "<",
            Self::Ge => ">=",
            Self::Le => "<=",
            Self::Like => "LIKE",
            Self::Ilike => "ILIKE",
            Self::In => "IN",
            Self::Between => "BETWEEN",
            Self::IsNull => "IS NULL",
            Self::IsNotNull => "IS NOT NULL",
        }
    }
}

/// Query builders validate `column` before SQL (`spec/protocol.md` §5.4.2).
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Condition {
    pub logic: Option<Logic>,
    #[serde(default)]
    pub not: bool,
    pub column: String,
    pub op: FilterOp,
    pub value: Option<FilterValue>,
    /// Table position, accepted only by [`parse_for_join`] (`spec/protocol.md` §5.11.3).
    #[serde(default)]
    pub join: Option<usize>,
    #[serde(default)]
    pub path: Option<Vec<PathStep>>,
    #[serde(default)]
    pub value_column: Option<ColumnOperand>,
}

/// A column compared with in place of a value (`spec/protocol.md` §5.4.2);
/// `join` is accepted only by [`parse_for_join`].
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ColumnOperand {
    pub column: String,
    #[serde(default)]
    pub join: Option<usize>,
}

/// One item of a filter (`spec/protocol.md` §5.4.2): a condition, or items
/// in parentheses. The SQL builders map `C` to their resolved conditions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FilterItem<C = Condition> {
    Condition(C),
    Group(FilterGroup<C>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FilterGroup<C = Condition> {
    pub logic: Option<Logic>,
    pub not: bool,
    pub items: Vec<FilterItem<C>>,
}

impl<C> FilterItem<C> {
    /// Maps every condition and keeps the groups; `f` also gets the
    /// condition's position, dotted through its groups (`1.0`).
    pub fn try_map_all<'a, D, E>(
        items: &'a [Self],
        f: &mut impl FnMut(&str, &'a C) -> Result<D, E>,
    ) -> Result<Vec<FilterItem<D>>, E> {
        fn go<'a, C, D, E>(
            items: &'a [FilterItem<C>],
            prefix: &str,
            f: &mut impl FnMut(&str, &'a C) -> Result<D, E>,
        ) -> Result<Vec<FilterItem<D>>, E> {
            let mut out = Vec::with_capacity(items.len());
            for (i, item) in items.iter().enumerate() {
                let at = position(prefix, i);
                out.push(match item {
                    FilterItem::Condition(c) => FilterItem::Condition(f(&at, c)?),
                    FilterItem::Group(g) => FilterItem::Group(FilterGroup {
                        logic: g.logic,
                        not: g.not,
                        items: go(&g.items, &at, f)?,
                    }),
                });
            }
            Ok(out)
        }
        go(items, "", f)
    }

    /// Whether `f` is true of a condition, at any depth.
    pub fn any(items: &[Self], f: &impl Fn(&C) -> bool) -> bool {
        items.iter().any(|item| match item {
            FilterItem::Condition(c) => f(c),
            FilterItem::Group(g) => Self::any(&g.items, f),
        })
    }

    pub fn map_all<'a, D>(items: &'a [Self], f: &mut impl FnMut(&'a C) -> D) -> Vec<FilterItem<D>> {
        let mapped: Result<_, std::convert::Infallible> =
            Self::try_map_all(items, &mut |_, c| Ok(f(c)));
        match mapped {
            Ok(items) => items,
        }
    }
}

fn position(prefix: &str, i: usize) -> String {
    if prefix.is_empty() {
        i.to_string()
    } else {
        format!("{prefix}.{i}")
    }
}

/// The wire item before it is known to be a condition or a group.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct RawItem {
    logic: Option<Logic>,
    #[serde(default)]
    not: bool,
    column: Option<String>,
    op: Option<FilterOp>,
    value: Option<FilterValue>,
    #[serde(default)]
    join: Option<usize>,
    #[serde(default)]
    path: Option<Vec<PathStep>>,
    #[serde(default)]
    value_column: Option<ColumnOperand>,
    group: Option<Vec<RawItem>>,
}

fn from_raw(raw: Vec<RawItem>, prefix: &str) -> Result<Vec<FilterItem>, FilterError> {
    let mut items = Vec::with_capacity(raw.len());
    for (i, r) in raw.into_iter().enumerate() {
        let at = position(prefix, i);
        items.push(match r.group {
            Some(group) => {
                let condition_field = r.column.is_some()
                    || r.op.is_some()
                    || r.value.is_some()
                    || r.join.is_some()
                    || r.path.is_some()
                    || r.value_column.is_some();
                if condition_field {
                    return Err(err(format!(
                        "condition {at}: a group carries only logic, not and group"
                    )));
                }
                FilterItem::Group(FilterGroup {
                    logic: r.logic,
                    not: r.not,
                    items: from_raw(group, &at)?,
                })
            }
            None => FilterItem::Condition(Condition {
                logic: r.logic,
                not: r.not,
                column: r
                    .column
                    .ok_or_else(|| err(format!("condition {at}: missing column")))?,
                op: r
                    .op
                    .ok_or_else(|| err(format!("condition {at}: missing op")))?,
                value: r.value,
                join: r.join,
                path: r.path,
                value_column: r.value_column,
            }),
        });
    }
    Ok(items)
}

/// The structural rules of `spec/protocol.md` §5.4.2 that span items:
/// `logic` on every item but the first of each array, group depth and
/// size, the condition count; and per condition its value shape, its path
/// and, unless `allow_join`, the absence of `join`.
pub fn check_items(items: &[FilterItem], allow_join: bool) -> Result<(), FilterError> {
    fn go(
        items: &[FilterItem],
        prefix: &str,
        depth: usize,
        allow_join: bool,
        count: &mut usize,
    ) -> Result<(), FilterError> {
        for (i, item) in items.iter().enumerate() {
            let at = position(prefix, i);
            let logic = match item {
                FilterItem::Condition(c) => c.logic,
                FilterItem::Group(g) => g.logic,
            };
            match (i, logic) {
                (0, Some(_)) if prefix.is_empty() => {
                    return Err(err("logic must be absent on the first condition"))
                }
                (0, Some(_)) => {
                    return Err(err(format!(
                        "condition {at}: logic must be absent on the first item of a group"
                    )))
                }
                (1.., None) => {
                    return Err(err(format!(
                        "condition {at} is missing logic (\"AND\" or \"OR\")"
                    )))
                }
                _ => {}
            }
            match item {
                FilterItem::Group(g) => {
                    if depth == MAX_GROUP_DEPTH {
                        return Err(err(format!(
                            "condition {at}: groups nest at most {MAX_GROUP_DEPTH} deep"
                        )));
                    }
                    if g.items.is_empty() {
                        return Err(err(format!(
                            "condition {at}: a group needs at least one item"
                        )));
                    }
                    go(&g.items, &at, depth + 1, allow_join, count)?;
                }
                FilterItem::Condition(c) => {
                    *count += 1;
                    let operand_join = c.value_column.as_ref().and_then(|v| v.join);
                    if (c.join.is_some() || operand_join.is_some()) && !allow_join {
                        return Err(err("join is only valid on the join route"));
                    }
                    match &c.value_column {
                        Some(_) => check_value_column(c),
                        None => check_value_shape(c.op, c.value.as_ref()),
                    }
                    .map_err(|e| err(format!("condition {at}: {e}")))?;
                    if let Some(path) = &c.path {
                        check_path(path).map_err(|e| err(format!("condition {at}: {e}")))?;
                    }
                }
            }
        }
        Ok(())
    }
    let mut count = 0;
    go(items, "", 0, allow_join, &mut count)?;
    if count > MAX_CONDITIONS {
        return Err(err(format!(
            "too many conditions: {count} (max {MAX_CONDITIONS})"
        )));
    }
    Ok(())
}

/// One step of a condition's `path` into a JSON column.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PathStep {
    Key(String),
    Index(u32),
}

impl<'de> serde::Deserialize<'de> for PathStep {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Step;
        impl serde::de::Visitor<'_> for Step {
            type Value = PathStep;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                write!(f, "a key string or an index from 0 to {MAX_PATH_INDEX}")
            }
            fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<PathStep, E> {
                Ok(PathStep::Key(v.to_string()))
            }
            fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<PathStep, E> {
                u32::try_from(v)
                    .map(PathStep::Index)
                    .map_err(|_| E::custom(format!("path index {v} is above {MAX_PATH_INDEX}")))
            }
            fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<PathStep, E> {
                match u64::try_from(v) {
                    Ok(u) => self.visit_u64(u),
                    Err(_) => Err(E::custom("a path index cannot be negative")),
                }
            }
            fn visit_f64<E: serde::de::Error>(self, v: f64) -> Result<PathStep, E> {
                if v.fract() != 0.0 || !(0.0..=f64::from(u32::MAX)).contains(&v) {
                    return Err(E::custom(format!(
                        "path index {v} is not a whole number from 0 to {MAX_PATH_INDEX}"
                    )));
                }
                Ok(PathStep::Index(v as u32))
            }
        }
        d.deserialize_any(Step)
    }
}

/// Checks a condition's `path` (`spec/protocol.md` §5.4.2): keys a path
/// string could not hold literally are refused, so no port escapes one.
pub fn check_path(path: &[PathStep]) -> Result<(), FilterError> {
    if !(1..=MAX_PATH_STEPS).contains(&path.len()) {
        return Err(err(format!(
            "path needs 1 to {MAX_PATH_STEPS} steps, got {}",
            path.len()
        )));
    }
    for step in path {
        let key = match step {
            PathStep::Index(i) if *i > MAX_PATH_INDEX => {
                return Err(err(format!("path index {i} is above {MAX_PATH_INDEX}")))
            }
            PathStep::Index(_) => continue,
            PathStep::Key(key) => key,
        };
        if !(1..=MAX_PATH_KEY_BYTES).contains(&key.len()) {
            return Err(err(format!(
                "path key must be 1 to {MAX_PATH_KEY_BYTES} bytes, got {}",
                key.len()
            )));
        }
        if key.chars().any(|c| c == '"' || c == '\\' || c < '\u{20}') {
            return Err(err(format!(
                "path key {key:?} contains a quote, a backslash or a control character"
            )));
        }
    }
    Ok(())
}

/// One value of a filter, by how the user typed it (`spec/protocol.md` §5.4.2).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FilterLiteral {
    Text(String),
    Bool(bool),
    /// The digits as typed, matching [`is_number`].
    Number(String),
}

impl FilterLiteral {
    /// The value as the user typed it, without quotes.
    pub fn as_text(&self) -> &str {
        match self {
            Self::Text(v) | Self::Number(v) => v,
            Self::Bool(true) => "true",
            Self::Bool(false) => "false",
        }
    }
}

impl From<&str> for FilterLiteral {
    fn from(v: &str) -> Self {
        Self::Text(v.to_string())
    }
}

/// Whether `v` is a number `spec/filter-dsl.md` §2 reads without quotes: an
/// optional sign, digits with an optional `.` among or beside them, and an
/// optional exponent.
pub fn is_number(v: &str) -> bool {
    fn unsigned(v: &str) -> &str {
        v.strip_prefix(['+', '-']).unwrap_or(v)
    }
    let digits = |v: &str| v.bytes().all(|b| b.is_ascii_digit());
    let v = unsigned(v);
    let (mantissa, exponent) = match v.split_once(['e', 'E']) {
        Some((m, e)) => (m, Some(unsigned(e))),
        None => (v, None),
    };
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    !(whole.is_empty() && fraction.is_empty())
        && digits(whole)
        && digits(fraction)
        && exponent.is_none_or(|e| !e.is_empty() && digits(e))
}

/// One value for most ops; a list for `IN` and `BETWEEN`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FilterValue {
    One(FilterLiteral),
    List(Vec<FilterLiteral>),
}

impl FilterValue {
    pub fn items(&self) -> &[FilterLiteral] {
        match self {
            Self::One(v) => std::slice::from_ref(v),
            Self::List(v) => v,
        }
    }
}

impl<T: Into<FilterLiteral>> From<T> for FilterValue {
    fn from(v: T) -> Self {
        Self::One(v.into())
    }
}

const VALUE_FORMS: &str = "a string, true, false or {\"number\": \"60\"}";

struct LiteralVisitor;

impl<'de> serde::de::Visitor<'de> for LiteralVisitor {
    type Value = FilterLiteral;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str(VALUE_FORMS)
    }
    fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<FilterLiteral, E> {
        Ok(v.into())
    }
    fn visit_bool<E: serde::de::Error>(self, v: bool) -> Result<FilterLiteral, E> {
        Ok(FilterLiteral::Bool(v))
    }
    fn visit_map<A: serde::de::MapAccess<'de>>(self, map: A) -> Result<FilterLiteral, A::Error> {
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Wire {
            number: String,
        }
        let Wire { number } =
            serde::Deserialize::deserialize(serde::de::value::MapAccessDeserializer::new(map))?;
        if !is_number(&number) {
            return Err(serde::de::Error::custom(format!(
                "{number:?} is not a number"
            )));
        }
        Ok(FilterLiteral::Number(number))
    }
}

impl<'de> serde::Deserialize<'de> for FilterLiteral {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(LiteralVisitor)
    }
}

impl<'de> serde::Deserialize<'de> for FilterValue {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Value;
        impl<'de> serde::de::Visitor<'de> for Value {
            type Value = FilterValue;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                write!(f, "{VALUE_FORMS}, or an array of these")
            }
            fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<FilterValue, E> {
                LiteralVisitor.visit_str(v).map(FilterValue::One)
            }
            fn visit_bool<E: serde::de::Error>(self, v: bool) -> Result<FilterValue, E> {
                LiteralVisitor.visit_bool(v).map(FilterValue::One)
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                map: A,
            ) -> Result<FilterValue, A::Error> {
                LiteralVisitor.visit_map(map).map(FilterValue::One)
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                seq: A,
            ) -> Result<FilterValue, A::Error> {
                serde::Deserialize::deserialize(serde::de::value::SeqAccessDeserializer::new(seq))
                    .map(FilterValue::List)
            }
        }
        d.deserialize_any(Value)
    }
}

/// A condition with a `value_column` takes a comparison op, and no `value`
/// or `path` (`spec/protocol.md` §5.4.2).
fn check_value_column(c: &Condition) -> Result<(), FilterError> {
    if !c.op.is_comparison() {
        return Err(err(format!(
            "op {:?} takes no value_column; only =, !=, >, <, >= and <= compare two columns",
            c.op.as_wire()
        )));
    }
    if c.value.is_some() {
        return Err(err("give value or value_column, not both"));
    }
    if c.path.is_some() {
        return Err(err("a path can't be compared with a value_column"));
    }
    Ok(())
}

/// Checks a condition's value against its op (`spec/protocol.md` §5.4.2).
pub fn check_value_shape(op: FilterOp, value: Option<&FilterValue>) -> Result<(), FilterError> {
    let wire = op.as_wire();
    match (op, value) {
        (FilterOp::IsNull | FilterOp::IsNotNull, None) => Ok(()),
        (FilterOp::IsNull | FilterOp::IsNotNull, Some(_)) => {
            Err(err(format!("op {wire:?} takes no value")))
        }
        (_, None) => Err(err(format!("op {wire:?} requires a value"))),
        (FilterOp::In, Some(FilterValue::List(items)))
            if (1..=MAX_IN_ITEMS).contains(&items.len()) =>
        {
            Ok(())
        }
        (FilterOp::In, Some(_)) => Err(err(format!(
            "op \"IN\" needs an array of 1 to {MAX_IN_ITEMS} values"
        ))),
        (FilterOp::Between, Some(FilterValue::List(items))) if items.len() == 2 => Ok(()),
        (FilterOp::Between, Some(_)) => Err(err(
            "op \"BETWEEN\" needs an array of two values, [low, high]",
        )),
        (FilterOp::Like | FilterOp::Ilike, Some(FilterValue::One(FilterLiteral::Text(_)))) => {
            Ok(())
        }
        (FilterOp::Like | FilterOp::Ilike, Some(_)) => {
            Err(err(format!("op {wire:?} needs a string value")))
        }
        (_, Some(FilterValue::One(_))) => Ok(()),
        (_, Some(FilterValue::List(_))) => Err(err(format!("op {wire:?} needs one value"))),
    }
}

/// The bytes of a `\x00ff` value; `None` for any other text.
pub fn hex_bytes(v: &str) -> Option<Vec<u8>> {
    let (pairs, []) = v.strip_prefix("\\x")?.as_bytes().as_chunks::<2>() else {
        return None;
    };
    let nibble = |b: u8| (b as char).to_digit(16).map(|n| n as u8);
    pairs
        .iter()
        .map(|&[hi, lo]| Some(nibble(hi)? << 4 | nibble(lo)?))
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FilterError(pub String);

impl std::fmt::Display for FilterError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for FilterError {}

fn err(message: impl Into<String>) -> FilterError {
    FilterError(message.into())
}

pub fn parse(raw: &str) -> Result<Vec<FilterItem>, FilterError> {
    parse_inner(raw, false)
}

/// Like [`parse`], but conditions may carry a `join` table position.
pub fn parse_for_join(raw: &str) -> Result<Vec<FilterItem>, FilterError> {
    parse_inner(raw, true)
}

fn parse_inner(raw: &str, allow_join: bool) -> Result<Vec<FilterItem>, FilterError> {
    // serde_json refuses nesting past 128 levels, so a deep `group` is a 400, never a stack overflow.
    let raw: Vec<RawItem> = serde_json::from_str(raw)
        .map_err(|e| err(format!("filter must be a JSON array of conditions: {e}")))?;
    let items = from_raw(raw, "")?;
    check_items(&items, allow_join)?;
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn with_path(path: &str) -> Result<Vec<Condition>, FilterError> {
        let items = parse(&format!(
            r#"[{{"column": "doc", "path": {path}, "op": "=", "value": "x"}}]"#
        ))?;
        Ok(items
            .into_iter()
            .map(|item| match item {
                FilterItem::Condition(c) => c,
                FilterItem::Group(_) => unreachable!("a path test sends one condition"),
            })
            .collect())
    }

    #[test]
    fn groups_parse_and_errors_name_a_dotted_position() {
        let items = parse(
            r#"[{"column":"a","op":"IS NULL"},
                {"logic":"OR","not":true,"group":[{"column":"b","op":"=","value":"1"}]}]"#,
        )
        .unwrap();
        let FilterItem::Group(g) = &items[1] else {
            panic!("expected a group: {items:?}")
        };
        assert_eq!((g.logic, g.not, g.items.len()), (Some(Logic::Or), true, 1));

        let e =
            parse(r#"[{"group":[{"column":"a","op":"IS NULL"},{"column":"b","op":"IS NULL"}]}]"#)
                .unwrap_err();
        assert!(e.0.contains("condition 0.1 is missing logic"), "{e}");
        let e = parse(r#"[{"group":[{"column":"a","op":"=","value":["x"]}]}]"#).unwrap_err();
        assert!(e.0.starts_with("condition 0.0: "), "{e}");
        let e = parse(r#"[{"group":[{"column":"a","join":0,"op":"IS NULL"}]}]"#).unwrap_err();
        assert!(e.0.contains("join"), "{e}");
        assert!(parse_for_join(r#"[{"group":[{"column":"a","join":0,"op":"IS NULL"}]}]"#).is_ok());
    }

    #[test]
    fn deep_group_nesting_is_an_error_not_a_crash() {
        let deep = format!(
            r#"[{}{{"column":"a","op":"IS NULL"}}{}]"#,
            r#"{"group":["#.repeat(5000),
            "]}".repeat(5000)
        );
        assert!(parse(&deep).is_err());
    }

    #[test]
    fn path_steps_are_keys_or_indexes() {
        let c = with_path(r#"["arr", 0, "0", "user id", 2147483647]"#).unwrap();
        assert_eq!(
            c[0].path.as_deref().unwrap(),
            [
                PathStep::Key("arr".into()),
                PathStep::Index(0),
                PathStep::Key("0".into()),
                PathStep::Key("user id".into()),
                PathStep::Index(MAX_PATH_INDEX),
            ]
        );
        assert!(with_path(&format!(r#"["{}"]"#, "é".repeat(127))).is_ok());
        assert!(with_path(r#"["' OR 1=1 --", "$", ".", "[", "*"]"#).is_ok());
        for (whole, index) in [("[1.0]", 1), ("[1e0]", 1), ("[-0]", 0)] {
            let c = with_path(whole).unwrap();
            assert_eq!(c[0].path.as_deref().unwrap(), [PathStep::Index(index)]);
        }
    }

    #[test]
    fn bad_paths_are_rejected() {
        let long = "k".repeat(MAX_PATH_KEY_BYTES + 1);
        let wide = "é".repeat(128);
        for bad in [
            "[]",
            r#"["a","b","c","d","e","f","g","h","i"]"#,
            "[-1]",
            "[-1.0]",
            "[1.5]",
            "[2147483648]",
            "[2147483648.0]",
            "[1e400]",
            r#"[""]"#,
            &format!(r#"["{long}"]"#),
            &format!(r#"["{wide}"]"#),
            r#"["say "hi""]"#,
            r#"["a\b"]"#,
            r#"["a"]"#,
            r#""status""#,
            "[null]",
            "[true]",
            r#"[["a"]]"#,
        ] {
            assert!(with_path(bad).is_err(), "accepted path {bad}");
        }
        assert!(check_path(&[PathStep::Index(MAX_PATH_INDEX + 1)]).is_err());
    }

    #[test]
    fn a_value_keeps_how_it_was_typed() {
        let value = |v: &str| {
            let raw = format!(r#"[{{"column":"a","op":"=","value":{v}}}]"#);
            let items = parse(&raw).map_err(|e| e.0)?;
            let FilterItem::Condition(c) = &items[0] else {
                unreachable!()
            };
            Ok::<_, String>(c.value.clone().unwrap().items()[0].clone())
        };
        assert_eq!(value(r#""60""#).unwrap(), FilterLiteral::Text("60".into()));
        assert_eq!(value("true").unwrap(), FilterLiteral::Bool(true));
        for n in ["60", "-1.5e3", ".5", "+7.", "9007199254740993", "1E+9"] {
            let got = value(&format!(r#"{{"number":"{n}"}}"#)).unwrap();
            assert_eq!(got, FilterLiteral::Number(n.into()));
        }
        for bad in ["", "-", ".", "1e", "e5", "1 ", "0x1", "NaN", "1.2.3", "--1"] {
            assert!(
                value(&format!(r#"{{"number":"{bad}"}}"#)).is_err(),
                "{bad:?}"
            );
        }
        for bad in [
            "60",
            "null",
            r#"{"number":60}"#,
            r#"{"number":"1","x":1}"#,
            "{}",
        ] {
            assert!(value(bad).is_err(), "{bad}");
        }
    }
}
