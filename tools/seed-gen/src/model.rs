//! The seed's schema, written once for every dialect. A table, column,
//! index or comment a dialect leaves out is left out by a capability flag
//! on `Dialect`, never by editing this model per engine.

use crate::dialect::Dialect;
use crate::fixtures;

/// A column's logical type; `Dialect::ty` spells it per engine.
#[derive(Clone, Copy)]
pub enum Ty {
    Uuid,
    BigIdentity,
    Int,
    SmallInt,
    BigInt,
    Numeric(u8, u8),
    Real,
    Bool,
    Text,
    Varchar(u16),
    Enum(&'static str),
    Jsonb,
    Json,
    TextArray,
    Inet,
    Bytea,
    TimestampTz,
    Date,
    /// An engine's own spelling, for fixture tables built per engine.
    Raw(&'static str),
}

#[derive(Clone, Copy)]
pub enum Default {
    Bool(bool),
    Int(i64),
    Str(&'static str),
    Now,
    CurrentDate,
    RandomUuid,
    JsonObject,
    JsonArray,
}

/// A single-column foreign key. `schema: None` is the default schema.
#[derive(Clone, Copy)]
pub struct Fk {
    pub schema: Option<&'static str>,
    pub table: &'static str,
    pub column: &'static str,
    pub on_delete: Option<&'static str>,
    pub on_update: Option<&'static str>,
}

pub fn refs(table: &'static str) -> Fk {
    Fk {
        schema: None,
        table,
        column: "id",
        on_delete: None,
        on_update: None,
    }
}

impl Fk {
    fn in_schema(mut self, schema: &'static str) -> Fk {
        self.schema = Some(schema);
        self
    }
    fn on_delete(mut self, action: &'static str) -> Fk {
        self.on_delete = Some(action);
        self
    }
    fn on_update(mut self, action: &'static str) -> Fk {
        self.on_update = Some(action);
        self
    }
}

pub struct Col {
    pub name: &'static str,
    pub ty: Ty,
    pub pk: bool,
    pub not_null: bool,
    pub unique: bool,
    pub default: Option<Default>,
    /// `(constraint name, expression)`.
    pub check: Option<(&'static str, &'static str)>,
    pub fk: Option<Fk>,
    pub comment: Option<&'static str>,
}

pub fn col(name: &'static str, ty: Ty) -> Col {
    Col {
        name,
        ty,
        pk: false,
        not_null: false,
        unique: false,
        default: None,
        check: None,
        fk: None,
        comment: None,
    }
}

impl Col {
    pub fn pk(mut self) -> Col {
        self.pk = true;
        self
    }
    pub fn not_null(mut self) -> Col {
        self.not_null = true;
        self
    }
    fn unique(mut self) -> Col {
        self.unique = true;
        self
    }
    fn default(mut self, d: Default) -> Col {
        self.default = Some(d);
        self
    }
    fn check(mut self, name: &'static str, expr: &'static str) -> Col {
        self.check = Some((name, expr));
        self
    }
    pub fn fk(mut self, fk: Fk) -> Col {
        self.fk = Some(fk);
        self
    }
    fn comment(mut self, text: &'static str) -> Col {
        self.comment = Some(text);
        self
    }
}

/// A foreign key over several columns, into the same schema.
pub struct CompositeFk {
    pub columns: &'static [&'static str],
    pub table: &'static str,
    pub target: &'static [&'static str],
}

pub struct Index {
    pub name: &'static str,
    pub unique: bool,
    /// Column names, or an expression such as `lower(email)`.
    pub keys: &'static [&'static str],
    pub include: &'static [&'static str],
    pub predicate: Option<&'static str>,
}

impl Index {
    pub fn has_expression(&self) -> bool {
        self.keys.iter().any(|k| k.contains('('))
    }
}

fn index(name: &'static str, keys: &'static [&'static str]) -> Index {
    Index {
        name,
        unique: false,
        keys,
        include: &[],
        predicate: None,
    }
}

pub struct Table {
    pub schema: Option<&'static str>,
    pub name: &'static str,
    /// SQL comment written above the table.
    pub note: &'static str,
    pub cols: Vec<Col>,
    pub pk: &'static [&'static str],
    pub uniques: &'static [&'static [&'static str]],
    pub fks: Vec<CompositeFk>,
    pub indexes: Vec<Index>,
    pub comment: Option<&'static str>,
    /// False for the never-analyzed fixture.
    pub analyze: bool,
    /// A SQLite `STRICT` table.
    pub strict: bool,
    /// A SQLite `WITHOUT ROWID` table.
    pub without_rowid: bool,
}

pub fn table(name: &'static str, cols: Vec<Col>) -> Table {
    Table {
        schema: None,
        name,
        note: "",
        cols,
        pk: &[],
        uniques: &[],
        fks: Vec::new(),
        indexes: Vec::new(),
        comment: None,
        analyze: true,
        strict: false,
        without_rowid: false,
    }
}

impl Table {
    pub fn note(mut self, note: &'static str) -> Table {
        self.note = note;
        self
    }
    pub fn strict(mut self) -> Table {
        self.strict = true;
        self
    }
    pub fn without_rowid(mut self) -> Table {
        self.without_rowid = true;
        self
    }
    fn comment(mut self, text: &'static str) -> Table {
        self.comment = Some(text);
        self
    }
    fn no_analyze(mut self) -> Table {
        self.analyze = false;
        self
    }
    fn indexes(mut self, indexes: Vec<Index>) -> Table {
        self.indexes = indexes;
        self
    }
    fn in_schema(mut self, schema: &'static str) -> Table {
        self.schema = Some(schema);
        self
    }

    /// Whether `column` is part of a key, a foreign key or an index.
    pub fn keyed(&self, column: &str) -> bool {
        let c = self.cols.iter().find(|c| c.name == column);
        c.is_some_and(|c| c.pk || c.unique || c.fk.is_some())
            || self.pk.contains(&column)
            || self.uniques.iter().any(|u| u.contains(&column))
            || self.fks.iter().any(|f| f.columns.contains(&column))
            || self.indexes.iter().any(|i| i.keys.contains(&column))
    }
}

pub const ENUMS: [(&str, &[&str]); 4] = [
    (
        "order_status",
        &["pending", "completed", "cancelled", "refunded"],
    ),
    (
        "product_category",
        &["electronics", "books", "home", "toys", "apparel"],
    ),
    (
        "ticket_status",
        &["open", "in_progress", "resolved", "closed"],
    ),
    (
        "payment_status",
        &["pending", "succeeded", "failed", "refunded"],
    ),
];

/// The `§6` scoping fixture: a table in another schema that must never be
/// listed for the default schema, nor opened by name.
pub fn decoy() -> Table {
    table(
        "decoy_items",
        vec![
            col("id", Ty::BigIdentity).pk(),
            col("label", Ty::Text).not_null(),
        ],
    )
    .in_schema("other_schema")
    .note(
        "A second schema with one table: the fixture proving every catalog and\n\
         data query is scoped to the default schema (spec/protocol.md §6).\n\
         `decoy_items` must never appear in `/api/tables`, and must be rejected\n\
         as an unknown table if requested directly.",
    )
}

pub const DECOY_LABELS: [&str; 2] = ["decoy-1", "decoy-2"];

/// The default schema's tables, in creation order.
pub fn default_schema(d: &Dialect) -> Vec<Table> {
    use Ty::*;
    let mut tables = vec![
        table(
            "users",
            vec![
                col("id", Uuid).pk(),
                col("email", Text).not_null().unique(),
                col("full_name", Text).not_null(),
                col("age", SmallInt),
                col("is_active", Bool)
                    .not_null()
                    .default(Default::Bool(true)),
                col("login_count", Int).not_null().default(Default::Int(0)),
                col("metadata", Jsonb)
                    .not_null()
                    .default(Default::JsonObject)
                    .comment("Free-form per-user preferences and feature flags, stored as JSON."),
                col("last_login_at", TimestampTz),
                col("created_at", TimestampTz)
                    .not_null()
                    .default(Default::Now),
            ],
        )
        .comment("Registered application users.")
        // Structure fixtures for GET /api/tables/structure (spec/protocol.md §5.10).
        .indexes(vec![
            index("users_email_lower_idx", &["lower(email)"]),
            Index {
                include: &["login_count"],
                ..index("users_active_login_idx", &["is_active", "last_login_at"])
            },
        ]),
        table(
            "orders",
            vec![
                col("id", Uuid).pk().default(Default::RandomUuid),
                col("user_id", Uuid)
                    .not_null()
                    .fk(refs("users").on_delete("cascade"))
                    .comment("The user who placed this order."),
                col("status", Enum("order_status"))
                    .not_null()
                    .default(Default::Str("pending")),
                col("total_cents", Int).not_null(),
                col("discount_pct", Numeric(5, 2))
                    .comment("Percentage discount applied at checkout, if any."),
                col("tags", TextArray),
                col("line_items", Jsonb)
                    .not_null()
                    .default(Default::JsonArray),
                col("created_at", TimestampTz)
                    .not_null()
                    .default(Default::Now),
            ],
        )
        .comment("Customer orders placed against the product catalog.")
        .indexes(vec![Index {
            predicate: Some("status = 'pending'"),
            ..index("orders_pending_idx", &["user_id"])
        }]),
        table(
            "order_extra",
            vec![
                col("order_id", Uuid).pk().fk(refs("orders")),
                col("gift_message", Text),
                col("is_gift", Bool)
                    .not_null()
                    .default(Default::Bool(false)),
                col("created_at", TimestampTz)
                    .not_null()
                    .default(Default::Now),
            ],
        )
        .note("1:1 detail table: order_id is both this table's own PK and an FK into orders(id)."),
        table(
            "products",
            vec![
                col("id", BigIdentity).pk(),
                col("sku", Varchar(20)).not_null().unique(),
                col("name", Text).not_null(),
                col("category", Enum("product_category")).not_null(),
                col("price", Numeric(10, 2)).not_null(),
                col("weight_kg", Real),
                col("in_stock", Bool)
                    .not_null()
                    .default(Default::Bool(true)),
                col("description", Text),
                col("created_on", Date)
                    .not_null()
                    .default(Default::CurrentDate),
            ],
        ),
        table(
            "events",
            vec![
                col("id", BigIdentity).pk(),
                col("user_id", Uuid).fk(refs("users").on_delete("set null").on_update("cascade")),
                col("event_type", Text).not_null(),
                col("payload", Jsonb)
                    .not_null()
                    .default(Default::JsonObject),
                col("ip_address", Inet),
                col("duration_ms", Int),
                col("occurred_at", TimestampTz)
                    .not_null()
                    .default(Default::Now),
                col("is_test", Bool)
                    .not_null()
                    .default(Default::Bool(false)),
            ],
        ),
        table(
            "sessions",
            vec![
                col("id", Uuid).pk().default(Default::RandomUuid),
                col("user_id", Uuid).not_null().fk(refs("users")),
                col("device_type", Varchar(20)).not_null(),
                col("user_agent", Text).not_null(),
                col("ip_address", Inet),
                col("started_at", TimestampTz).not_null(),
                col("ended_at", TimestampTz),
            ],
        )
        .comment("Login sessions, one row per device/browser session."),
        table(
            "reviews",
            vec![
                col("id", BigIdentity).pk(),
                col("user_id", Uuid).not_null().fk(refs("users")),
                col("product_id", BigInt).not_null().fk(refs("products")),
                col("order_id", Uuid).fk(refs("orders")),
                col("rating", SmallInt)
                    .not_null()
                    .check("reviews_rating_check", "rating between 1 and 5"),
                col("title", Text),
                col("body", Text),
                col("is_verified_purchase", Bool)
                    .not_null()
                    .default(Default::Bool(false)),
                col("created_at", TimestampTz)
                    .not_null()
                    .default(Default::Now),
            ],
        )
        .comment("Product reviews left by users, optionally tied to a verified order.")
        .indexes(vec![index(
            "reviews_product_created_idx",
            &["product_id", "created_at"],
        )]),
        table(
            "support_tickets",
            vec![
                col("id", BigIdentity).pk(),
                col("user_id", Uuid).not_null().fk(refs("users")),
                col("assigned_admin_id", Uuid).fk(refs("users")),
                col("order_id", Uuid).fk(refs("orders")),
                col("subject", Text).not_null(),
                col("description", Text)
                    .not_null()
                    .comment("Full ticket body as submitted by the customer."),
                col("status", Enum("ticket_status"))
                    .not_null()
                    .default(Default::Str("open")),
                col("created_at", TimestampTz).not_null(),
                col("resolved_at", TimestampTz),
            ],
        )
        .comment("Customer support tickets, optionally assigned to a staff user."),
        table(
            "payments",
            vec![
                col("id", BigIdentity).pk(),
                col("order_id", Uuid).not_null().fk(refs("orders")),
                col("processed_by_user_id", Uuid).fk(refs("users")),
                col("related_event_id", BigInt).fk(refs("events")),
                col("amount_cents", Int).not_null(),
                col("status", Enum("payment_status"))
                    .not_null()
                    .default(Default::Str("pending")),
                col("gateway_response", Jsonb)
                    .not_null()
                    .default(Default::JsonObject),
                col("created_at", TimestampTz).not_null(),
            ],
        ),
        table(
            "audit_log",
            vec![
                col("id", BigIdentity).pk(),
                col("actor_user_id", Uuid).fk(refs("users")),
                col("session_id", Uuid).fk(refs("sessions")),
                col("event_id", BigInt).fk(refs("events")),
                col("action", Text).not_null(),
                col("details", Jsonb)
                    .not_null()
                    .default(Default::JsonObject),
                col("occurred_at", TimestampTz).not_null(),
            ],
        ),
        table(
            "saved_reports",
            vec![
                col("id", BigIdentity).pk(),
                col("name", Text).not_null(),
                col("is_public", Bool)
                    .not_null()
                    .default(Default::Bool(false)),
                col("created_at", TimestampTz)
                    .not_null()
                    .default(Default::Now),
            ],
        )
        .note(
            "Deliberately zero rows, and analyzed: the genuine empty-table state,\n\
             not the \"no statistics yet\" one.",
        ),
        Table {
            pk: &["warehouse_code", "bin_code"],
            ..table(
                "inventory_locations",
                vec![
                    col("warehouse_code", Varchar(10)).not_null(),
                    col("bin_code", Varchar(10)).not_null(),
                    col("label", Text),
                    col("capacity", Int).not_null().default(Default::Int(100)),
                ],
            )
            .note(
                "Composite primary key: inventory_counts' (warehouse_code, bin_code) FK\n\
                 references this pair together, never either column alone — the\n\
                 conformance fixture for \"composite FKs omit key/references metadata\n\
                 entirely\" (spec/protocol.md §5.4.1).",
            )
        },
        Table {
            fks: vec![CompositeFk {
                columns: &["warehouse_code", "bin_code"],
                table: "inventory_locations",
                target: &["warehouse_code", "bin_code"],
            }],
            ..table(
                "inventory_counts",
                vec![
                    col("id", BigIdentity).pk(),
                    col("warehouse_code", Varchar(10)).not_null(),
                    col("bin_code", Varchar(10)).not_null(),
                    col("product_id", BigInt).fk(refs("products")),
                    col("quantity", Int).not_null(),
                    col("photo", Bytea),
                    col("counted_at", TimestampTz)
                        .not_null()
                        .default(Default::Now),
                ],
            )
            .note(
                "product_id is an ordinary single-column FK (contrast with the composite\n\
                 one below); photo is the binary fixture.",
            )
        },
        Table {
            analyze: false,
            ..table(
                "feature_flags",
                vec![
                    col("id", BigIdentity).pk(),
                    col("key", Text).not_null().unique(),
                    col("enabled", Bool).not_null().default(Default::Bool(true)),
                    col("rollout_pct", SmallInt),
                    col("created_at", TimestampTz)
                        .not_null()
                        .default(Default::Now),
                ],
            )
            .note(
                "Deliberately never analyzed: the empty-common-values and\n\
                 -1-approx_rows conformance fixture.",
            )
        },
        Table {
            uniques: &[&["hits", "day", "path"]],
            ..table(
                "page_hits",
                vec![
                    col("path", Text).not_null(),
                    col("day", Date).not_null(),
                    col("hits", Int).not_null(),
                    col("ref_code", Text).unique(),
                    col("detail", Json),
                ],
            )
            .note(
                "No primary key on purpose: rows tie-break on (path, day), the shortest\n\
                 unique key whose columns are all NOT NULL (spec/protocol.md §5.4). The\n\
                 shorter or earlier-named nullable, partial and expression keys must be skipped.",
            )
            .indexes(vec![
                Index {
                    unique: true,
                    ..index("page_hits_path_day", &["path", "day"])
                },
                Index {
                    unique: true,
                    predicate: Some("hits > 1000000"),
                    ..index("page_hits_a_top", &["hits"])
                },
                Index {
                    unique: true,
                    ..index("page_hits_a_lower_path", &["lower(path)", "day"])
                },
            ])
        },
        fixtures::typed_samples_table(d),
        table(
            "json_docs",
            vec![
                col("id", Int).pk(),
                col("doc", Jsonb),
                col("doc_json", Json),
            ],
        )
        .note(
            "JSON path filter rows (spec/protocol.md §5.4.2): a JSON null, a missing\n\
             key, a nested object, an array, booleans, a decimal, and keys holding\n\
             `.`, a space, `*` and a non-ASCII letter. Row 6 never yields a value.",
        ),
        table(
            "_conformance_meta",
            vec![
                col("seed_version", Text).not_null(),
                col("dialect", Text).not_null(),
                col("checksum", Text).not_null(),
                col("generated_at", TimestampTz)
                    .not_null()
                    .default(Default::Now),
            ],
        )
        .note(
            "Conformance sentinel: the runner reads it to check the seed's version and\n\
             dialect. Never analyzed: its row is inserted last, after the analyze pass.",
        )
        .comment("Conformance-suite sentinel row; not part of the application schema.")
        .no_analyze(),
    ];
    // Engine-only fixtures go before the sentinel, which must stay last.
    let sentinel = tables.len() - 1;
    tables.splice(sentinel..sentinel, fixtures::engine_tables(d));
    tables
}

/// A fulfilment subsystem in its own schema, referencing the default one:
/// the cross-schema FK fixture. `shipments.order_id` is a lone, required
/// cross-schema FK; `shipment_events` has a same-schema FK and a nullable
/// cross-schema one on the same row.
pub fn warehouse() -> Vec<Table> {
    use Ty::*;
    vec![
        table(
            "carriers",
            vec![
                col("id", BigIdentity).pk(),
                col("name", Text).not_null().unique(),
                col("contact_email", Text),
                col("is_active", Bool)
                    .not_null()
                    .default(Default::Bool(true)),
            ],
        )
        .in_schema("warehouse"),
        table(
            "shipments",
            vec![
                col("id", BigIdentity).pk(),
                col("order_id", Uuid).not_null().fk(refs("orders")),
                col("carrier_id", BigInt).fk(refs("carriers").in_schema("warehouse")),
                col("tracking_number", Varchar(30)).not_null(),
                col("status", Varchar(20)).not_null(),
                col("shipped_at", TimestampTz).not_null(),
                col("delivered_at", TimestampTz),
            ],
        )
        .in_schema("warehouse")
        .comment("Outbound shipments fulfilling orders placed in the default schema."),
        table(
            "shipment_events",
            vec![
                col("id", BigIdentity).pk(),
                col("shipment_id", BigInt)
                    .not_null()
                    .fk(refs("shipments").in_schema("warehouse")),
                col("handled_by_user_id", Uuid).fk(refs("users")),
                col("event_type", Varchar(30)).not_null(),
                col("occurred_at", TimestampTz).not_null(),
                col("notes", Text),
            ],
        )
        .in_schema("warehouse"),
        table(
            "users",
            vec![
                col("id", BigIdentity).pk(),
                col("username", Text).not_null().unique(),
                col("shift", Varchar(10)).not_null(),
            ],
        )
        .in_schema("warehouse")
        .comment("Warehouse floor accounts; not the same table as the default schema's users."),
    ]
}

pub const ACTIVE_USERS_VIEW: &str =
    "create view active_users as select id, email, full_name from users where is_active;";
