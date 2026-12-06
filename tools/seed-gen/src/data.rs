//! The seed's rows, drawn once from the seeded RNG and rendered unchanged
//! for every dialect, so every engine holds the same data.
//!
//! Draw order is load-bearing: any extra, missing or reordered draw shifts
//! every later value. Keep each generator's draws in their current order,
//! and never branch on a dialect here.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

use fake::faker::company::en::Buzzword;
use fake::faker::internet::en::{IPv4, SafeEmail};
use fake::faker::lorem::en::{Paragraph, Paragraphs};
use fake::faker::name::en::Name;
use fake::rand::rngs::StdRng;
use fake::rand::seq::IndexedRandom;
use fake::rand::{RngExt, SeedableRng};
use fake::Fake;
use uuid::Uuid;

use crate::value::{Rows, V};

const SEED: u64 = 20260716;
const USER_COUNT: usize = 50;
const PRODUCT_COUNT: usize = 80;
pub const EVENT_COUNT: usize = 400;
const SESSION_COUNT: usize = 120;
// Two "tens of thousands" tables, so pagination and large-count UI paths
// see real volume.
const REVIEWS_PER_PRODUCT_MIN: u32 = 130;
const REVIEWS_PER_PRODUCT_MAX: u32 = 220;
const SUPPORT_TICKET_COUNT: usize = 350;
const AUDIT_LOG_COUNT: usize = 30_000;
const FEATURE_FLAG_COUNT: usize = 6;
const INVENTORY_COUNT_ROWS: usize = 40;
const CARRIER_COUNT: usize = 6;

const ROLE_POOL: [&str; 6] = ["admin", "user", "user", "user", "support", "moderator"];
/// Roles that may be a ticket's assignee or a payment's processor.
const STAFF_ROLES: [&str; 3] = ["admin", "support", "moderator"];

const ORDER_STATUSES: [&str; 6] = [
    "pending",
    "completed",
    "completed",
    "completed",
    "cancelled",
    "refunded",
];
const ORDER_TAG_POOL: [&str; 5] = [
    "priority",
    "gift-wrap",
    "backorder",
    "fragile",
    "international",
];

const SESSION_DEVICES: [&str; 4] = ["desktop", "mobile", "tablet", "bot"];
const SESSION_USER_AGENTS: [&str; 5] = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
    "Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
    "curl/8.7.1",
];

/// Every generated table's rows, in insert order: the default schema's,
/// then the `warehouse` schema's.
pub struct Dataset {
    pub default_schema: Vec<Rows>,
    pub warehouse: Vec<Rows>,
}

pub fn generate() -> Dataset {
    let mut rng = StdRng::seed_from_u64(SEED);
    let rng = &mut rng;
    let mut out = Vec::new();

    let users = gen_users(rng);
    out.push(users_rows(&users));
    let orders = gen_orders(rng, &users);
    out.push(orders_rows(&orders));
    out.push(order_extra(rng, &orders));
    out.push(products(rng));
    out.push(events(rng, &users));
    let sessions = gen_sessions(rng, &users);
    out.push(sessions_rows(&sessions));

    // A review's or ticket's order is always one of that same user's orders.
    let mut orders_by_user: HashMap<Uuid, Vec<Uuid>> = HashMap::new();
    for o in &orders {
        orders_by_user.entry(o.user_id).or_default().push(o.id);
    }
    let staff_users: Vec<&GenUser> = users
        .iter()
        .filter(|u| STAFF_ROLES.contains(&u.role))
        .collect();

    out.push(reviews(rng, &users, &orders_by_user));
    out.push(support_tickets(rng, &users, &staff_users, &orders_by_user));
    out.push(payments(rng, &orders, &staff_users));
    out.push(audit_log(rng, &users, &sessions));
    let (locations, location_rows) = inventory_locations(rng);
    out.push(location_rows);
    out.push(inventory_counts(rng, &locations));
    out.push(feature_flags(rng));

    let mut warehouse = vec![carriers(rng)];
    let (shipped_offsets_mins, shipment_rows) = shipments(rng, &orders);
    warehouse.push(shipment_rows);
    warehouse.push(shipment_events(rng, &shipped_offsets_mins, &staff_users));
    warehouse.push(warehouse_users());
    Dataset {
        default_schema: out,
        warehouse,
    }
}

/// v4 UUID drawn from the seeded RNG; `Uuid::new_v4()` would use the system RNG.
fn gen_uuid(rng: &mut StdRng) -> Uuid {
    let mut bytes = [0u8; 16];
    rng.fill(&mut bytes);
    uuid::Builder::from_random_bytes(bytes).into_uuid()
}

fn rows(
    schema: Option<&'static str>,
    table: &'static str,
    identity: Option<&'static str>,
    columns: &'static [&'static str],
    rows: Vec<Vec<V>>,
) -> Rows {
    Rows {
        schema,
        table,
        identity,
        columns,
        rows,
    }
}

struct GenUser {
    id: Uuid,
    email: String,
    full_name: String,
    age: Option<u8>,
    is_active: bool,
    login_count: u32,
    metadata: String,
    role: &'static str,
    last_login_offset_mins: Option<u32>,
    created_offset_days: u32,
}

fn gen_users(rng: &mut StdRng) -> Vec<GenUser> {
    let mut seen_emails = HashSet::new();
    let mut users = Vec::with_capacity(USER_COUNT);

    for _ in 0..USER_COUNT {
        let full_name: String = Name().fake_with_rng(rng);
        let email = loop {
            let candidate: String = SafeEmail().fake_with_rng::<String, _>(rng);
            if seen_emails.insert(candidate.clone()) {
                break candidate;
            }
        };
        let age = if rng.random_bool(0.1) {
            None
        } else {
            Some(rng.random_range(18..75))
        };
        let role = *ROLE_POOL.choose(rng).unwrap();
        let mut metadata = format!(r#"{{"role": "{role}""#);
        if rng.random_bool(0.5) {
            let theme = if rng.random_bool(0.5) {
                "dark"
            } else {
                "light"
            };
            let _ = write!(metadata, r#", "prefs": {{"theme": "{theme}"}}"#);
        }
        if rng.random_bool(0.15) {
            metadata.push_str(r#", "beta_features": ["new_dashboard"]"#);
        }
        metadata.push('}');

        users.push(GenUser {
            id: gen_uuid(rng),
            email,
            full_name,
            age,
            is_active: rng.random_bool(0.85),
            login_count: rng.random_range(0..500),
            metadata,
            role,
            last_login_offset_mins: if rng.random_bool(0.15) {
                None
            } else {
                Some(rng.random_range(10..130_000))
            },
            created_offset_days: rng.random_range(1..400),
        });
    }
    users
}

fn users_rows(users: &[GenUser]) -> Rows {
    rows(
        None,
        "users",
        None,
        &[
            "id",
            "email",
            "full_name",
            "age",
            "is_active",
            "login_count",
            "metadata",
            "last_login_at",
            "created_at",
        ],
        users
            .iter()
            .map(|u| {
                vec![
                    V::Uuid(u.id),
                    V::text(&u.email),
                    V::text(&u.full_name),
                    V::opt(u.age, |a| V::Int(a.into())),
                    V::Bool(u.is_active),
                    V::Int(u.login_count.into()),
                    V::Jsonb(u.metadata.clone()),
                    V::opt(u.last_login_offset_mins, V::TsMinusMins),
                    V::TsMinusDays(u.created_offset_days),
                ]
            })
            .collect(),
    )
}

struct GenOrder {
    id: Uuid,
    user_id: Uuid,
    status: &'static str,
    total_cents: i32,
    discount_pct: Option<f64>,
    tags: Option<Vec<&'static str>>,
    line_items: Vec<String>,
    created_offset_mins: u32,
}

fn gen_orders(rng: &mut StdRng, users: &[GenUser]) -> Vec<GenOrder> {
    let mut orders = Vec::new();

    for u in users {
        let n_orders = rng.random_range(0..9);
        for _ in 0..n_orders {
            let status = *ORDER_STATUSES.choose(rng).unwrap();
            let total_cents = rng.random_range(300..25_000);
            let discount_pct = if rng.random_bool(0.3) {
                Some(rng.random_range(200..4000) as f64 / 100.0)
            } else {
                None
            };
            let tags = if rng.random_bool(0.3) {
                let n = rng.random_range(1..=2);
                Some(ORDER_TAG_POOL.sample(rng, n).copied().collect())
            } else {
                None
            };
            let n_items = rng.random_range(1..=4);
            let line_items: Vec<String> = (0..n_items)
                .map(|_| {
                    format!(
                        r#"{{"sku": "WIDGET-{}", "qty": {}}}"#,
                        rng.random_range(1000..9999),
                        rng.random_range(1..4)
                    )
                })
                .collect();
            let created_offset_mins = rng.random_range(60..288_000);
            orders.push(GenOrder {
                id: gen_uuid(rng),
                user_id: u.id,
                status,
                total_cents,
                discount_pct,
                tags,
                line_items,
                created_offset_mins,
            });
        }
    }
    orders
}

fn orders_rows(orders: &[GenOrder]) -> Rows {
    rows(
        None,
        "orders",
        None,
        &[
            "id",
            "user_id",
            "status",
            "total_cents",
            "discount_pct",
            "tags",
            "line_items",
            "created_at",
        ],
        orders
            .iter()
            .map(|o| {
                vec![
                    V::Uuid(o.id),
                    V::Uuid(o.user_id),
                    V::text(o.status),
                    V::Int(o.total_cents.into()),
                    V::opt(o.discount_pct, |d| V::Num(format!("{d:.2}"))),
                    V::opt(o.tags.clone(), V::TextArray),
                    V::Jsonb(format!("[{}]", o.line_items.join(", "))),
                    V::TsMinusMins(o.created_offset_mins),
                ]
            })
            .collect(),
    )
}

/// The PK-plus-FK fixture: `order_id` is both the primary key and a foreign
/// key into `orders`. Only some orders get a row, created with its order.
fn order_extra(rng: &mut StdRng, orders: &[GenOrder]) -> Rows {
    let messages = [
        "Happy birthday!",
        "Congrats on the new place.",
        "Thanks for everything.",
        "Enjoy!",
    ];
    let mut out = Vec::new();
    for o in orders {
        if !rng.random_bool(0.15) {
            continue;
        }
        let is_gift = rng.random_bool(0.7);
        let message = if is_gift && rng.random_bool(0.8) {
            Some(*messages.choose(rng).unwrap())
        } else {
            None
        };
        out.push(vec![
            V::Uuid(o.id),
            V::opt(message, V::text),
            V::Bool(is_gift),
            V::TsMinusMins(o.created_offset_mins),
        ]);
    }
    rows(
        None,
        "order_extra",
        None,
        &["order_id", "gift_message", "is_gift", "created_at"],
        out,
    )
}

fn products(rng: &mut StdRng) -> Rows {
    let categories: [(&str, &str, &[&str]); 5] = [
        (
            "electronics",
            "ELEC",
            &[
                "Mouse",
                "Keyboard",
                "Monitor",
                "Webcam",
                "Speaker",
                "Charger",
                "Router",
                "Headphones",
            ],
        ),
        (
            "books",
            "BOOK",
            &[
                "Programming Guide",
                "Design Handbook",
                "Field Notes",
                "Reference Manual",
                "Anthology",
            ],
        ),
        (
            "home",
            "HOME",
            &[
                "Mug",
                "Desk Lamp",
                "Blanket",
                "Organizer",
                "Candle",
                "Planter",
            ],
        ),
        (
            "toys",
            "TOYS",
            &[
                "Building Blocks",
                "Puzzle",
                "Action Figure",
                "Board Game",
                "Plush Toy",
            ],
        ),
        (
            "apparel",
            "APRL",
            &["Socks", "Jacket", "Tote Bag", "Cap", "Scarf", "Gloves"],
        ),
    ];
    let mut counters = [1000u32; 5];

    let mut out = Vec::with_capacity(PRODUCT_COUNT);
    for _ in 0..PRODUCT_COUNT {
        let cat_idx = rng.random_range(0..categories.len());
        let (category, prefix, nouns) = categories[cat_idx];
        counters[cat_idx] += 1;
        let sku = format!("{prefix}-{}", counters[cat_idx]);
        let buzzword: String = Buzzword().fake_with_rng(rng);
        let noun = nouns.choose(rng).unwrap();
        let name = format!("{buzzword} {noun}");
        let price = rng.random_range(500..50_000) as f64 / 100.0;
        let weight = if rng.random_bool(0.1) {
            None
        } else {
            Some(rng.random_range(5..1500) as f32 / 100.0)
        };
        let in_stock = rng.random_bool(0.8);
        let description = if rng.random_bool(0.5) {
            let p: String = Paragraph(1..3).fake_with_rng(rng);
            Some(p)
        } else {
            None
        };
        let created_days_ago = rng.random_range(1..400);
        out.push(vec![
            V::Text(sku),
            V::Text(name),
            V::text(category),
            V::Num(format!("{price:.2}")),
            V::opt(weight, |w| V::Num(format!("{w:.2}"))),
            V::Bool(in_stock),
            V::opt(description, V::Text),
            V::DateMinusDays(created_days_ago),
        ]);
    }
    rows(
        None,
        "products",
        Some("id"),
        &[
            "sku",
            "name",
            "category",
            "price",
            "weight_kg",
            "in_stock",
            "description",
            "created_on",
        ],
        out,
    )
}

fn events(rng: &mut StdRng, users: &[GenUser]) -> Rows {
    let event_types = [
        "page_view",
        "click",
        "signup",
        "purchase",
        "error",
        "logout",
        "search",
        "add_to_cart",
    ];
    let paths = [
        "/app/dashboard",
        "/app/settings",
        "/app/billing",
        "/app/profile",
        "/app/search",
    ];

    let mut out = Vec::with_capacity(EVENT_COUNT);
    for i in 0..EVENT_COUNT {
        let user_id = if rng.random_bool(0.12) {
            None
        } else {
            Some(users.choose(rng).unwrap().id)
        };
        let event_type = *event_types.choose(rng).unwrap();
        let path = *paths.choose(rng).unwrap();
        let ip: String = IPv4().fake_with_rng(rng);
        let duration = if rng.random_bool(0.2) {
            None
        } else {
            Some(rng.random_range(5..5000i32))
        };
        let occurred_mins_ago = rng.random_range(1..130_000);
        let is_test = rng.random_bool(0.05);
        out.push(vec![
            V::opt(user_id, V::Uuid),
            V::text(event_type),
            V::Jsonb(format!(r#"{{"path": "{path}", "n": {i}}}"#)),
            V::Inet(ip),
            V::opt(duration, |d| V::Int(d.into())),
            V::TsMinusMins(occurred_mins_ago),
            V::Bool(is_test),
        ]);
    }
    rows(
        None,
        "events",
        Some("id"),
        &[
            "user_id",
            "event_type",
            "payload",
            "ip_address",
            "duration_ms",
            "occurred_at",
            "is_test",
        ],
        out,
    )
}

struct GenSession {
    id: Uuid,
    started_offset_mins: u32,
    ended_offset_mins: Option<u32>,
    device: &'static str,
    user_agent: &'static str,
    ip: String,
    user_id: Uuid,
}

fn gen_sessions(rng: &mut StdRng, users: &[GenUser]) -> Vec<GenSession> {
    let mut sessions = Vec::with_capacity(SESSION_COUNT);
    for _ in 0..SESSION_COUNT {
        let user_id = users.choose(rng).unwrap().id;
        let device = *SESSION_DEVICES.choose(rng).unwrap();
        let user_agent = *SESSION_USER_AGENTS.choose(rng).unwrap();
        let ip: String = IPv4().fake_with_rng(rng);
        // Started far enough back that a plausible session length still ends in the past.
        let started_offset_mins = rng.random_range(300..90_000);
        let ended_offset_mins = if rng.random_bool(0.2) {
            None
        } else {
            let length = rng.random_range(1..180);
            Some(started_offset_mins - length)
        };
        sessions.push(GenSession {
            id: gen_uuid(rng),
            started_offset_mins,
            ended_offset_mins,
            device,
            user_agent,
            ip,
            user_id,
        });
    }
    sessions
}

fn sessions_rows(sessions: &[GenSession]) -> Rows {
    rows(
        None,
        "sessions",
        None,
        &[
            "id",
            "user_id",
            "device_type",
            "user_agent",
            "ip_address",
            "started_at",
            "ended_at",
        ],
        sessions
            .iter()
            .map(|s| {
                vec![
                    V::Uuid(s.id),
                    V::Uuid(s.user_id),
                    V::text(s.device),
                    V::text(s.user_agent),
                    V::Inet(s.ip.clone()),
                    V::TsMinusMins(s.started_offset_mins),
                    V::opt(s.ended_offset_mins, V::TsMinusMins),
                ]
            })
            .collect(),
    )
}

/// One of the two bulk tables: 80 products × 130–220 reviews each. A
/// verified purchase's order is always one of the reviewer's own orders.
fn reviews(rng: &mut StdRng, users: &[GenUser], orders_by_user: &HashMap<Uuid, Vec<Uuid>>) -> Rows {
    let rating_pool: [i16; 8] = [5, 5, 5, 4, 4, 3, 2, 1];
    let title_pool = [
        "Exceeded expectations",
        "Does the job",
        "Would buy again",
        "Not what I expected",
        "Solid value",
        "Mixed feelings",
        "Highly recommend",
        "Fell short",
    ];

    let mut out = Vec::new();
    for product_id in 1i64..=(PRODUCT_COUNT as i64) {
        let n_reviews = rng.random_range(REVIEWS_PER_PRODUCT_MIN..=REVIEWS_PER_PRODUCT_MAX);
        for _ in 0..n_reviews {
            let user = users.choose(rng).unwrap();
            let rating = *rating_pool.choose(rng).unwrap();
            let title = if rng.random_bool(0.6) {
                Some(*title_pool.choose(rng).unwrap())
            } else {
                None
            };
            let body = if rng.random_bool(0.75) {
                let p: String = Paragraph(1..3).fake_with_rng(rng);
                Some(p)
            } else {
                None
            };
            let (order_id, verified) = if rng.random_bool(0.4) {
                match orders_by_user.get(&user.id).filter(|v| !v.is_empty()) {
                    Some(user_orders) => (Some(*user_orders.choose(rng).unwrap()), true),
                    None => (None, false),
                }
            } else {
                (None, false)
            };
            let created_offset_mins = rng.random_range(10..200_000);
            out.push(vec![
                V::Uuid(user.id),
                V::Int(product_id),
                V::opt(order_id, V::Uuid),
                V::Int(rating.into()),
                V::opt(title, V::text),
                V::opt(body, V::Text),
                V::Bool(verified),
                V::TsMinusMins(created_offset_mins),
            ]);
        }
    }
    rows(
        None,
        "reviews",
        Some("id"),
        &[
            "user_id",
            "product_id",
            "order_id",
            "rating",
            "title",
            "body",
            "is_verified_purchase",
            "created_at",
        ],
        out,
    )
}

/// `assigned_admin_id` is a second foreign key from one table to `users`.
/// Every 4th ticket gets a 3–6 paragraph description, the large-text fixture.
fn support_tickets(
    rng: &mut StdRng,
    users: &[GenUser],
    staff_users: &[&GenUser],
    orders_by_user: &HashMap<Uuid, Vec<Uuid>>,
) -> Rows {
    let statuses = [
        "open",
        "open",
        "in_progress",
        "resolved",
        "resolved",
        "closed",
    ];
    let subjects = [
        "Order has not arrived",
        "Unable to log in",
        "Requesting a refund",
        "Charged twice for one order",
        "Question about my account",
        "Product arrived damaged",
        "How do I change my email",
        "App keeps crashing at checkout",
        "Missing item from order",
        "Need to update shipping address",
    ];

    let mut out = Vec::with_capacity(SUPPORT_TICKET_COUNT);
    for i in 0..SUPPORT_TICKET_COUNT {
        let user = users.choose(rng).unwrap();
        let assigned = if !staff_users.is_empty() && rng.random_bool(0.75) {
            Some(staff_users.choose(rng).unwrap().id)
        } else {
            None
        };
        let order_id = if rng.random_bool(0.5) {
            orders_by_user
                .get(&user.id)
                .filter(|v| !v.is_empty())
                .map(|v| *v.choose(rng).unwrap())
        } else {
            None
        };
        let subject = *subjects.choose(rng).unwrap();
        let description = if i % 4 == 0 {
            let paras: Vec<String> = Paragraphs(3..6).fake_with_rng(rng);
            paras.join("\n\n")
        } else {
            Paragraph(1..2).fake_with_rng(rng)
        };
        let status = *statuses.choose(rng).unwrap();
        let created_offset_mins = rng.random_range(60..300_000);
        let resolved_offset_mins = if matches!(status, "resolved" | "closed") {
            Some(rng.random_range(0..created_offset_mins))
        } else {
            None
        };
        out.push(vec![
            V::Uuid(user.id),
            V::opt(assigned, V::Uuid),
            V::opt(order_id, V::Uuid),
            V::text(subject),
            V::Text(description),
            V::text(status),
            V::TsMinusMins(created_offset_mins),
            V::opt(resolved_offset_mins, V::TsMinusMins),
        ]);
    }
    rows(
        None,
        "support_tickets",
        Some("id"),
        &[
            "user_id",
            "assigned_admin_id",
            "order_id",
            "subject",
            "description",
            "status",
            "created_at",
            "resolved_at",
        ],
        out,
    )
}

fn small_gateway_response(rng: &mut StdRng) -> String {
    let gateway = *["stripe", "braintree", "adyen"].choose(rng).unwrap();
    let txn_id: u64 = rng.random_range(100_000_000..999_999_999);
    format!(r#"{{"gateway": "{gateway}", "transaction_id": "txn_{txn_id}"}}"#)
}

/// The large, nested JSON fixture: several levels and an array of objects.
fn large_gateway_response(rng: &mut StdRng) -> String {
    let gateway = *["stripe", "braintree", "adyen"].choose(rng).unwrap();
    let codes = [
        "card_declined",
        "insufficient_funds",
        "expired_card",
        "processor_error",
        "fraud_suspected",
    ];
    let txn_id: u64 = rng.random_range(100_000_000..999_999_999);
    let score = rng.random_range(40..99);
    let required = rng.random_bool(0.5);
    let country = *["US", "CA", "GB", "DE"].choose(rng).unwrap();
    let postal: u32 = rng.random_range(10000..99999);
    let procref: u32 = rng.random_range(1000..9999);
    let network = *["visa", "mastercard", "amex"].choose(rng).unwrap();
    let auth: u32 = rng.random_range(100000..999999);

    let n_attempts = rng.random_range(2..=3);
    let attempts: Vec<String> = (0..n_attempts)
        .map(|n| {
            let code = *codes.choose(rng).unwrap();
            let at_offset: u32 = rng.random_range(1..5000);
            format!(
                r#"{{"attempt": {}, "code": "{code}", "at_offset_mins": {at_offset}}}"#,
                n + 1
            )
        })
        .collect();

    format!(
        r#"{{"gateway": "{gateway}", "transaction_id": "txn_{txn_id}", "risk": {{"score": {score}, "flags": ["velocity", "mismatched_cvv"], "review": {{"required": {required}, "reviewer": null}}}}, "attempts": [{attempts_joined}], "billing_address": {{"country": "{country}", "postal_code": "{postal}"}}, "raw": {{"processor_ref": "ref_{procref}", "network": "{network}", "auth_code": "{auth}"}}}}"#,
        attempts_joined = attempts.join(", "),
    )
}

/// Mostly one payment per order; pending orders sometimes have none, and a
/// refunded order gets a second row for the refund.
fn payments(rng: &mut StdRng, orders: &[GenOrder], staff_users: &[&GenUser]) -> Rows {
    let mut out = Vec::new();
    for o in orders {
        if o.status == "pending" && rng.random_bool(0.4) {
            continue;
        }
        let primary_status = match o.status {
            "completed" => *["succeeded", "succeeded", "succeeded", "failed"]
                .choose(rng)
                .unwrap(),
            "refunded" => "succeeded",
            "cancelled" => "failed",
            _ => *["pending", "failed"].choose(rng).unwrap(),
        };
        let gap = rng.random_range(1..2000).min(o.created_offset_mins);
        let primary_offset = o.created_offset_mins - gap;
        let processed_by = if matches!(primary_status, "failed" | "refunded")
            && !staff_users.is_empty()
            && rng.random_bool(0.5)
        {
            Some(staff_users.choose(rng).unwrap().id)
        } else {
            None
        };
        let related_event = if rng.random_bool(0.3) {
            Some(rng.random_range(1..=(EVENT_COUNT as i64)))
        } else {
            None
        };
        let gateway_response = if primary_status == "failed" {
            large_gateway_response(rng)
        } else {
            small_gateway_response(rng)
        };
        out.push(vec![
            V::Uuid(o.id),
            V::opt(processed_by, V::Uuid),
            V::opt(related_event, V::Int),
            V::Int(o.total_cents.into()),
            V::text(primary_status),
            V::Jsonb(gateway_response),
            V::TsMinusMins(primary_offset),
        ]);

        if o.status == "refunded" {
            let refund_gap = rng.random_range(1..1000).min(primary_offset);
            let refund_offset = primary_offset - refund_gap;
            let refund_processed_by = if !staff_users.is_empty() {
                Some(staff_users.choose(rng).unwrap().id)
            } else {
                None
            };
            out.push(vec![
                V::Uuid(o.id),
                V::opt(refund_processed_by, V::Uuid),
                V::opt(related_event, V::Int),
                V::Int(i64::from(-o.total_cents)),
                V::text("refunded"),
                V::Jsonb(large_gateway_response(rng)),
                V::TsMinusMins(refund_offset),
            ]);
        }
    }
    rows(
        None,
        "payments",
        Some("id"),
        &[
            "order_id",
            "processed_by_user_id",
            "related_event_id",
            "amount_cents",
            "status",
            "gateway_response",
            "created_at",
        ],
        out,
    )
}

/// The other bulk table. All three foreign keys are nullable, as for
/// system-initiated entries.
fn audit_log(rng: &mut StdRng, users: &[GenUser], sessions: &[GenSession]) -> Rows {
    let actions = [
        "user.login",
        "user.logout",
        "user.password_reset",
        "order.created",
        "order.status_changed",
        "order.refunded",
        "product.updated",
        "payment.processed",
        "payment.failed",
        "permission.changed",
        "export.requested",
        "admin.impersonation_started",
        "settings.updated",
        "ticket.assigned",
        "ticket.resolved",
    ];

    let mut out = Vec::with_capacity(AUDIT_LOG_COUNT);
    for i in 0..AUDIT_LOG_COUNT {
        let actor = if rng.random_bool(0.7) {
            Some(users.choose(rng).unwrap().id)
        } else {
            None
        };
        let session = if rng.random_bool(0.4) {
            Some(sessions.choose(rng).unwrap().id)
        } else {
            None
        };
        let event = if rng.random_bool(0.5) {
            Some(rng.random_range(1..=(EVENT_COUNT as i64)))
        } else {
            None
        };
        let action = *actions.choose(rng).unwrap();
        let occurred_offset_mins = rng.random_range(1..500_000);
        out.push(vec![
            V::opt(actor, V::Uuid),
            V::opt(session, V::Uuid),
            V::opt(event, V::Int),
            V::text(action),
            V::Jsonb(format!(r#"{{"seq": {i}}}"#)),
            V::TsMinusMins(occurred_offset_mins),
        ]);
    }
    rows(
        None,
        "audit_log",
        Some("id"),
        &[
            "actor_user_id",
            "session_id",
            "event_id",
            "action",
            "details",
            "occurred_at",
        ],
        out,
    )
}

/// Written out of key order, so storage order differs from the
/// `(warehouse_code, bin_code)` order a request with no sort must return.
const INVENTORY_LOCATIONS_WRITE_ORDER: [usize; 8] = [6, 0, 4, 3, 1, 7, 5, 2];

/// The composite-primary-key half of the composite-FK fixture. Returns the
/// key pairs, in key order, for `inventory_counts` to pick from.
fn inventory_locations(rng: &mut StdRng) -> (Vec<(String, String)>, Rows) {
    let mut pairs = Vec::new();
    for wh in ["WH1", "WH2"] {
        for bin_n in 1..=4 {
            pairs.push((wh.to_string(), format!("A{bin_n:02}")));
        }
    }
    let mut in_key_order: Vec<Option<Vec<V>>> = pairs
        .iter()
        .map(|(wh, bin)| {
            let label = if rng.random_bool(0.7) {
                V::Text(format!("Aisle {bin} — {wh}"))
            } else {
                V::Null
            };
            let capacity = rng.random_range(20..500i32);
            Some(vec![
                V::text(wh),
                V::text(bin),
                label,
                V::Int(capacity.into()),
            ])
        })
        .collect();
    let written = INVENTORY_LOCATIONS_WRITE_ORDER
        .iter()
        .map(|&i| in_key_order[i].take().unwrap())
        .collect();
    let rows = rows(
        None,
        "inventory_locations",
        None,
        &["warehouse_code", "bin_code", "label", "capacity"],
        written,
    );
    (pairs, rows)
}

/// The composite-FK half: `(warehouse_code, bin_code)` reference
/// `inventory_locations` together. `photo` is the binary fixture.
fn inventory_counts(rng: &mut StdRng, locations: &[(String, String)]) -> Rows {
    let mut out = Vec::with_capacity(INVENTORY_COUNT_ROWS);
    for _ in 0..INVENTORY_COUNT_ROWS {
        let (wh, bin) = locations.choose(rng).unwrap();
        let product_id = rng.random_range(1..=(PRODUCT_COUNT as i64));
        let quantity = rng.random_range(0..2000i32);
        let photo = if rng.random_bool(0.3) {
            let len = rng.random_range(4..12);
            let mut bytes = vec![0u8; len];
            rng.fill(bytes.as_mut_slice());
            Some(bytes)
        } else {
            None
        };
        let counted_offset_days = rng.random_range(0..200);
        out.push(vec![
            V::text(wh),
            V::text(bin),
            V::Int(product_id),
            V::Int(quantity.into()),
            V::opt(photo, V::Bytes),
            V::TsMinusDays(counted_offset_days),
        ]);
    }
    rows(
        None,
        "inventory_counts",
        Some("id"),
        &[
            "warehouse_code",
            "bin_code",
            "product_id",
            "quantity",
            "photo",
            "counted_at",
        ],
        out,
    )
}

/// Never analyzed (see `render::analyze`): the no-statistics fixture.
fn feature_flags(rng: &mut StdRng) -> Rows {
    let keys = [
        "new_dashboard",
        "beta_checkout",
        "dark_mode_default",
        "export_v2",
        "inline_editing",
        "sibling_health_badges",
    ];
    let mut out = Vec::new();
    for key in keys.iter().take(keys.len().min(FEATURE_FLAG_COUNT)) {
        let enabled = rng.random_bool(0.6);
        let rollout = if enabled {
            V::Int(rng.random_range(0..=100i32).into())
        } else {
            V::Null
        };
        let created_days_ago = rng.random_range(1..300);
        out.push(vec![
            V::text(*key),
            V::Bool(enabled),
            rollout,
            V::DateMinusDays(created_days_ago),
        ]);
    }
    rows(
        None,
        "feature_flags",
        Some("id"),
        &["key", "enabled", "rollout_pct", "created_at"],
        out,
    )
}

const CARRIER_NAMES: [&str; CARRIER_COUNT] = [
    "Northwind Freight",
    "BlueDart Logistics",
    "Meridian Parcel",
    "Coastal Express",
    "Ironclad Shipping",
    "Swift Relay",
];

fn carriers(rng: &mut StdRng) -> Rows {
    let out = CARRIER_NAMES
        .iter()
        .map(|name| {
            let email: String = SafeEmail().fake_with_rng(rng);
            let active = rng.random_bool(0.85);
            vec![V::text(*name), V::Text(email), V::Bool(active)]
        })
        .collect();
    rows(
        Some("warehouse"),
        "carriers",
        Some("id"),
        &["name", "contact_email", "is_active"],
        out,
    )
}

/// Shares only its name and an `id` column, of another type, with `users`,
/// so a join naming both can tell them apart.
fn warehouse_users() -> Rows {
    let out = [
        ("dock-lead", "early"),
        ("picker-01", "late"),
        ("picker-02", "night"),
    ]
    .iter()
    .map(|(name, shift)| vec![V::text(*name), V::text(*shift)])
    .collect();
    rows(
        Some("warehouse"),
        "users",
        Some("id"),
        &["username", "shift"],
        out,
    )
}

const SHIPMENT_STATUS_POOL: [&str; 4] = ["in_transit", "delivered", "delivered", "returned"];

/// Cross-schema FK shape 1: `order_id` is the table's only foreign key,
/// required, into the default schema. Returns each shipment's `shipped_at`
/// offset in id order, so its events come after it.
fn shipments(rng: &mut StdRng, orders: &[GenOrder]) -> (Vec<u32>, Rows) {
    let mut shipped = Vec::new();
    let mut out = Vec::new();
    for o in orders {
        if o.status == "cancelled" || !rng.random_bool(0.7) {
            continue;
        }
        let carrier_id = if rng.random_bool(0.9) {
            Some(rng.random_range(1..=(CARRIER_COUNT as i64)))
        } else {
            None
        };
        let tracking_number = format!("TRK{:09}", rng.random_range(100_000_000u32..999_999_999));
        let status = *SHIPMENT_STATUS_POOL.choose(rng).unwrap();
        let ship_gap = rng.random_range(30..2000).min(o.created_offset_mins);
        let shipped_offset_mins = o.created_offset_mins - ship_gap;
        let delivered_offset_mins = if status == "delivered" {
            let delivery_gap = rng.random_range(60..4000).min(shipped_offset_mins);
            Some(shipped_offset_mins - delivery_gap)
        } else {
            None
        };
        shipped.push(shipped_offset_mins);
        out.push(vec![
            V::Uuid(o.id),
            V::opt(carrier_id, V::Int),
            V::Text(tracking_number),
            V::text(status),
            V::TsMinusMins(shipped_offset_mins),
            V::opt(delivered_offset_mins, V::TsMinusMins),
        ]);
    }
    let rows = rows(
        Some("warehouse"),
        "shipments",
        Some("id"),
        &[
            "order_id",
            "carrier_id",
            "tracking_number",
            "status",
            "shipped_at",
            "delivered_at",
        ],
        out,
    );
    (shipped, rows)
}

const SHIPMENT_EVENT_TYPES: [&str; 6] = [
    "label_created",
    "picked_up",
    "in_transit",
    "out_for_delivery",
    "delivered",
    "exception",
];

/// Cross-schema FK shape 2: a same-schema FK (`shipment_id`) and a nullable
/// cross-schema one (`handled_by_user_id`) on the same row.
fn shipment_events(
    rng: &mut StdRng,
    shipped_offsets_mins: &[u32],
    staff_users: &[&GenUser],
) -> Rows {
    let mut out = Vec::new();
    for (idx, &shipped_offset_mins) in shipped_offsets_mins.iter().enumerate() {
        let shipment_id = idx as i64 + 1;
        let n_events = rng.random_range(1..=4);
        for _ in 0..n_events {
            let handled_by = if !staff_users.is_empty() && rng.random_bool(0.4) {
                Some(staff_users.choose(rng).unwrap().id)
            } else {
                None
            };
            let event_type = *SHIPMENT_EVENT_TYPES.choose(rng).unwrap();
            let gap = rng.random_range(0..1500).min(shipped_offset_mins);
            let occurred_offset_mins = shipped_offset_mins - gap;
            let notes = if rng.random_bool(0.3) {
                let p: String = Paragraph(1..2).fake_with_rng(rng);
                Some(p)
            } else {
                None
            };
            out.push(vec![
                V::Int(shipment_id),
                V::opt(handled_by, V::Uuid),
                V::text(event_type),
                V::TsMinusMins(occurred_offset_mins),
                V::opt(notes, V::Text),
            ]);
        }
    }
    rows(
        Some("warehouse"),
        "shipment_events",
        Some("id"),
        &[
            "shipment_id",
            "handled_by_user_id",
            "event_type",
            "occurred_at",
            "notes",
        ],
        out,
    )
}
