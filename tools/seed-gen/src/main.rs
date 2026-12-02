//! Generates `.devcontainer/db/init/01-seed.sql`. Not part of the
//! `ashurbanipal` crate or its examples — a standalone dev-only tool, so
//! `fake`/`rand` never touch the library's own dependency tree.
//!
//! Regenerate after changing anything below:
//!
//! ```sh
//! cd tools/seed-gen
//! cargo run > ../../.devcontainer/db/init/01-seed.sql
//! ```
//!
//! Deterministic (fixed RNG seed) so regenerating without edits produces an
//! identical file — diffs only show up when the generator itself changes.
//!
//! `cargo run -- sqlite` emits a reduced, SQLite-flavored seed instead (no
//! schemas/enums/uuid/jsonb/array/inet/comments — see `generate_sqlite`),
//! consumed by `mise run rust:demo-sqlite`. `cargo run` / `cargo run --
//! postgres` is the default and stays byte-identical to before this existed.

use std::collections::HashMap;
use std::collections::HashSet;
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

const SEED: u64 = 20260716;
const USER_COUNT: usize = 50;
const PRODUCT_COUNT: usize = 80;
const EVENT_COUNT: usize = 400;
const SESSION_COUNT: usize = 120;
// Two "tens of thousands" tables, per the E2E-fixture brief: enough rows
// that pagination/virtualization/large-count UI paths are actually
// exercised rather than always seeing a handful of rows.
const REVIEWS_PER_PRODUCT_MIN: u32 = 130;
const REVIEWS_PER_PRODUCT_MAX: u32 = 220;
const SUPPORT_TICKET_COUNT: usize = 350;
const AUDIT_LOG_COUNT: usize = 30_000;
// `feature_flags` is the deliberately-never-`analyze`d table (conformance
// fixture: empty common-values list, `-1` approx_rows before first
// ANALYZE/VACUUM) — see the `analyze` block in `main()`.
const FEATURE_FLAG_COUNT: usize = 6;
const INVENTORY_COUNT_ROWS: usize = 40;
const CARRIER_COUNT: usize = 6;

/// Schema/content version stamped into `_conformance_meta` — the sentinel
/// `conformance/runner` checks for when it isn't asked to apply the seed
/// itself. Single source of truth shared with the runner via
/// `conformance/seed/VERSION`; bump that file (not this constant) when the
/// seed's shape changes in a way conformance tests depend on.
const CONFORMANCE_VERSION: &str = include_str!("../../../conformance/seed/VERSION");

/// Fixed anchor instant/date. Every generated timestamp/date is rendered as
/// this literal minus/offset by a (seeded-random, so still deterministic)
/// interval, instead of `now() - interval ...` / `current_date - N`. Those
/// forms bake in the wall-clock moment `01-seed.sql` actually runs against
/// Postgres, so the *rendered* date/time text drifts every time the
/// devcontainer is reseeded — bad for anything that asserts on or
/// screenshots rendered dates. The RNG-picked offsets stay exactly as
/// deterministic as before; only the reference point they're offset from is
/// now fixed instead of floating. Column *defaults* in the DDL (`default
/// now()`, `default current_date`) are untouched — those are for the host
/// app's own future writes, not this script's own INSERT values.
const ANCHOR_TS: &str = "2026-07-19 00:00:00+00";
const ANCHOR_DATE: &str = "2026-07-19";
/// Same instant as `ANCHOR_TS`, without the `+00` suffix — SQLite's
/// `datetime()`/`date()` modifier functions (used by the `sqlite` dialect
/// in place of Postgres `interval` arithmetic) don't parse a timezone offset.
const ANCHOR_TS_SQLITE: &str = "2026-07-19 00:00:00";

const ROLE_POOL: [&str; 6] = ["admin", "user", "user", "user", "support", "moderator"];
/// Roles treated as "staff" for picking a plausible assignee/processor on
/// the new tables below (`support_tickets.assigned_admin_id`,
/// `payments.processed_by_user_id`) — plain users are never assigned a
/// ticket or shown as having manually processed a payment.
const STAFF_ROLES: [&str; 3] = ["admin", "support", "moderator"];

const ORDER_STATUSES: [&str; 6] = [
    "pending",
    "completed",
    "completed",
    "completed",
    "cancelled",
    "refunded",
];
const ORDER_TAG_POOL: [&str; 5] = ["priority", "gift-wrap", "backorder", "fragile", "international"];

const SESSION_DEVICES: [&str; 4] = ["desktop", "mobile", "tablet", "bot"];
const SESSION_USER_AGENTS: [&str; 5] = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
    "Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
    "curl/8.7.1",
];

/// Escape a value for a single-quoted SQL string literal.
fn q(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// v4 UUID drawn from the seeded RNG — `Uuid::new_v4()` uses the system RNG
/// instead, which would break reproducibility.
fn gen_uuid(rng: &mut StdRng) -> Uuid {
    let mut bytes = [0u8; 16];
    rng.fill(&mut bytes);
    uuid::Builder::from_random_bytes(bytes).into_uuid()
}

/// `TIMESTAMPTZ` literal for the fixed anchor minus `mins` minutes — see
/// `ANCHOR_TS`.
fn ts_minus_mins(mins: u32) -> String {
    format!("TIMESTAMPTZ '{ANCHOR_TS}' - interval '{mins} minutes'")
}

/// `DATE` literal for the fixed anchor minus `days` days — see
/// `ANCHOR_DATE`.
fn date_minus_days(days: u32) -> String {
    format!("DATE '{ANCHOR_DATE}' - {days}")
}

/// `TIMESTAMPTZ` literal for the fixed anchor minus `days` days.
fn ts_minus_days(days: u32) -> String {
    format!("TIMESTAMPTZ '{ANCHOR_TS}' - interval '{days} days'")
}

fn uuid_sql(o: Option<Uuid>) -> String {
    o.map(|id| format!("'{id}'")).unwrap_or_else(|| "NULL".into())
}

fn int_sql(o: Option<i64>) -> String {
    o.map(|v| v.to_string()).unwrap_or_else(|| "NULL".into())
}

/// `bytea` hex-format literal (`'\x...'::bytea`), or `NULL`.
fn bytea_sql(bytes: Option<&[u8]>) -> String {
    match bytes {
        Some(b) => {
            let hex: String = b.iter().map(|byte| format!("{byte:02x}")).collect();
            format!("'\\x{hex}'::bytea")
        }
        None => "NULL".into(),
    }
}

/// FNV-1a 64-bit — informational only (`_conformance_meta.checksum`); the
/// runner's staleness check is the `seed_version` column, not this hash, so
/// there's no need to pull in a real hashing crate for a value nothing
/// re-derives.
fn fnv1a64(data: &str) -> u64 {
    const OFFSET_BASIS: u64 = 0xcbf29ce484222325;
    const PRIME: u64 = 0x100000001b3;
    let mut hash = OFFSET_BASIS;
    for byte in data.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(PRIME);
    }
    hash
}

fn main() {
    let dialect = std::env::args().nth(1).unwrap_or_else(|| "postgres".to_string());
    let mut rng = StdRng::seed_from_u64(SEED);
    let out = match dialect.as_str() {
        "postgres" => generate_postgres(&mut rng),
        "sqlite" => generate_sqlite(&mut rng),
        other => {
            eprintln!("unknown dialect {other:?} (expected \"postgres\" or \"sqlite\")");
            std::process::exit(1);
        }
    };
    print!("{out}");
}

/// The original, Postgres-flavored seed — unchanged from before the `sqlite`
/// dialect existed, so `mise run conformance:seed-check` keeps passing
/// byte-for-byte. Never branch on dialect inside this function or anything
/// it calls that draws from `rng` — that would shift every later RNG draw
/// and re-diff both committed seed files for no content reason.
fn generate_postgres(rng: &mut StdRng) -> String {
    let mut out = String::new();

    write_header(&mut out);
    write_schema(&mut out);

    let users = gen_users(rng);
    write_users(&mut out, &users);

    let orders = gen_orders(rng, &users);
    write_orders(&mut out, &orders);
    gen_and_write_order_extra(&mut out, rng, &orders);

    write_products(&mut out, rng);
    write_events(&mut out, rng, &users);

    let sessions = gen_sessions(rng, &users);
    write_sessions(&mut out, &sessions);

    // Index used by the new tables below to pick a *plausible* FK target
    // instead of any random row — e.g. a review's "verified purchase"
    // order must belong to that same review's user.
    let mut orders_by_user: HashMap<Uuid, Vec<Uuid>> = HashMap::new();
    for o in &orders {
        orders_by_user.entry(o.user_id).or_default().push(o.id);
    }
    let staff_users: Vec<&GenUser> = users
        .iter()
        .filter(|u| STAFF_ROLES.contains(&u.role))
        .collect();

    write_reviews(&mut out, rng, &users, &orders_by_user);
    write_support_tickets(&mut out, rng, &users, &staff_users, &orders_by_user);
    write_payments(&mut out, rng, &orders, &staff_users);
    write_audit_log(&mut out, rng, &users, &sessions);
    // saved_reports gets zero rows on purpose (see write_schema) — no
    // insert statement at all, just the `analyze` below so its
    // `pg_class.reltuples` reads back as 0 rather than -1.

    let locations = write_inventory_locations(&mut out, rng);
    write_inventory_counts(&mut out, rng, &locations);
    write_feature_flags(&mut out, rng);
    // feature_flags is deliberately excluded from analyze below.
    write_page_hits(&mut out);
    write_typed_samples(&mut out);
    write_json_docs(&mut out);

    write_carriers(&mut out, rng);
    let shipped_offsets_mins = write_shipments(&mut out, rng, &orders);
    write_shipment_events(&mut out, rng, &shipped_offsets_mins, &staff_users);
    write_warehouse_users(&mut out);

    out.push_str(
        "\n-- pg_class.reltuples is only populated by ANALYZE/autovacuum; without this,\n\
         -- a freshly seeded dev db shows -1 via /table-counts until autovacuum runs. This\n\
         -- also matters for saved_reports specifically: it has zero rows by design (an\n\
         -- empty-table UI state), and without an ANALYZE it wouldn't show up in pg_stats\n\
         -- at all, which would look like \"never analyzed\" rather than \"genuinely empty\".\n\
         analyze users;\n\
         analyze orders;\n\
         analyze order_extra;\n\
         analyze products;\n\
         analyze events;\n\
         analyze sessions;\n\
         analyze reviews;\n\
         analyze support_tickets;\n\
         analyze payments;\n\
         analyze audit_log;\n\
         analyze saved_reports;\n\
         analyze inventory_locations;\n\
         analyze inventory_counts;\n\
         analyze page_hits;\n\
         analyze typed_samples;\n\
         analyze json_docs;\n\
         analyze warehouse.carriers;\n\
         analyze warehouse.shipments;\n\
         analyze warehouse.shipment_events;\n\
         analyze warehouse.users;\n",
    );

    out.push_str(
        "\n-- /api/tables lists both with their kind (spec §5.2). The view keeps no row\n\
         -- estimate; the materialized view is analyzed so it has one.\n\
         create view active_users as select id, email, full_name from users where is_active;\n\
         create materialized view order_totals_by_status as\n\
         \x20   select status, count(*) as order_count, sum(total_cents) as total_cents from orders group by status;\n\
         analyze order_totals_by_status;\n",
    );

    write_conformance_meta(&mut out);

    out
}

fn write_header(out: &mut String) {
    out.push_str(
        "-- GENERATED FILE — do not hand-edit.\n\
         -- Source: tools/seed-gen (`cargo run` from that directory, output redirected here).\n\
         -- Realistic, varied data for exercising the Ashurbanipal DB browser: ten tables\n\
         -- spanning uuid/bigint-identity PKs, enums, numeric/real, arrays, inet, jsonb,\n\
         -- date/timestamptz, varchar(n), and NULLs throughout, plus single-column FKs\n\
         -- (including two distinct FK columns from one table to the same target) and one\n\
         -- deliberately empty table, across three schemas (public, other_schema, warehouse)\n\
         -- including cross-schema FKs. Idempotent (drops first) so it can be re-run against\n\
         -- a live dev db.\n\n\
         create extension if not exists pgcrypto;\n\n\
         -- A second schema with its own table, same name pattern as nothing else here —\n\
         -- the conformance fixture proving every catalog/data query is scoped to\n\
         -- current_schema() (spec/protocol.md §6) rather than enumerating every schema\n\
         -- on the connection: `decoy_items` must never appear in `/api/tables` (the\n\
         -- connection's `current_schema()` is `public`), and must be rejected as an\n\
         -- unknown table if requested directly.\n\
         drop schema if exists other_schema cascade;\n\
         create schema other_schema;\n\
         create table other_schema.decoy_items (\n\
         \x20   id bigint generated always as identity primary key,\n\
         \x20   label text not null\n\
         );\n\
         insert into other_schema.decoy_items (label) values ('decoy-1'), ('decoy-2');\n\n\
         -- A third schema, `warehouse`, whose tables reference `public` (see write_schema());\n\
         -- created there, after `public`'s tables exist, but dropped up front like\n\
         -- other_schema — `cascade` covers the ordering either way.\n\
         drop schema if exists warehouse cascade;\n\n\
         -- New tables are dropped before the originals they reference — `cascade` handles\n\
         -- dependent constraints/views either way, but this keeps the drop order honest.\n\
         drop materialized view if exists order_totals_by_status;\n\
         drop view if exists active_users;\n\
         drop table if exists _conformance_meta cascade;\n\
         drop table if exists json_docs cascade;\n\
         drop table if exists typed_samples cascade;\n\
         drop table if exists page_hits cascade;\n\
         drop table if exists feature_flags cascade;\n\
         drop table if exists inventory_counts cascade;\n\
         drop table if exists inventory_locations cascade;\n\
         drop table if exists audit_log cascade;\n\
         drop table if exists payments cascade;\n\
         drop table if exists support_tickets cascade;\n\
         drop table if exists reviews cascade;\n\
         drop table if exists saved_reports cascade;\n\
         drop table if exists sessions cascade;\n\
         drop table if exists events cascade;\n\
         drop table if exists order_extra cascade;\n\
         drop table if exists orders cascade;\n\
         drop table if exists products cascade;\n\
         drop table if exists users cascade;\n\
         drop type if exists ticket_status cascade;\n\
         drop type if exists payment_status cascade;\n\
         drop type if exists order_status cascade;\n\
         drop type if exists product_category cascade;\n\n",
    );
}

fn write_schema(out: &mut String) {
    out.push_str(
        "create type order_status as enum ('pending', 'completed', 'cancelled', 'refunded');\n\
         create type product_category as enum ('electronics', 'books', 'home', 'toys', 'apparel');\n\
         create type ticket_status as enum ('open', 'in_progress', 'resolved', 'closed');\n\
         create type payment_status as enum ('pending', 'succeeded', 'failed', 'refunded');\n\n\
         create table users (\n\
         \x20   id uuid primary key,\n\
         \x20   email text not null unique,\n\
         \x20   full_name text not null,\n\
         \x20   age smallint,\n\
         \x20   is_active boolean not null default true,\n\
         \x20   login_count integer not null default 0,\n\
         \x20   metadata jsonb not null default '{}',\n\
         \x20   last_login_at timestamptz,\n\
         \x20   created_at timestamptz not null default now()\n\
         );\n\n\
         create table orders (\n\
         \x20   id uuid primary key default gen_random_uuid(),\n\
         \x20   user_id uuid not null references users(id) on delete cascade,\n\
         \x20   status order_status not null default 'pending',\n\
         \x20   total_cents integer not null,\n\
         \x20   discount_pct numeric(5,2),\n\
         \x20   tags text[],\n\
         \x20   line_items jsonb not null default '[]',\n\
         \x20   created_at timestamptz not null default now()\n\
         );\n\n\
         -- 1:1 detail table: order_id is both this table's own PK and an FK into orders(id).\n\
         create table order_extra (\n\
         \x20   order_id uuid primary key references orders(id),\n\
         \x20   gift_message text,\n\
         \x20   is_gift boolean not null default false,\n\
         \x20   created_at timestamptz not null default now()\n\
         );\n\n\
         create table products (\n\
         \x20   id bigint generated always as identity primary key,\n\
         \x20   sku varchar(20) not null unique,\n\
         \x20   name text not null,\n\
         \x20   category product_category not null,\n\
         \x20   price numeric(10,2) not null,\n\
         \x20   weight_kg real,\n\
         \x20   in_stock boolean not null default true,\n\
         \x20   description text,\n\
         \x20   created_on date not null default current_date\n\
         );\n\n\
         create table events (\n\
         \x20   id bigint generated always as identity primary key,\n\
         \x20   user_id uuid references users(id) on delete set null on update cascade,\n\
         \x20   event_type text not null,\n\
         \x20   payload jsonb not null default '{}',\n\
         \x20   ip_address inet,\n\
         \x20   duration_ms integer,\n\
         \x20   occurred_at timestamptz not null default now(),\n\
         \x20   is_test boolean not null default false\n\
         );\n\n\
         create table sessions (\n\
         \x20   id uuid primary key default gen_random_uuid(),\n\
         \x20   user_id uuid not null references users(id),\n\
         \x20   device_type varchar(20) not null,\n\
         \x20   user_agent text not null,\n\
         \x20   ip_address inet,\n\
         \x20   started_at timestamptz not null,\n\
         \x20   ended_at timestamptz\n\
         );\n\n\
         create table reviews (\n\
         \x20   id bigint generated always as identity primary key,\n\
         \x20   user_id uuid not null references users(id),\n\
         \x20   product_id bigint not null references products(id),\n\
         \x20   order_id uuid references orders(id),\n\
         \x20   rating smallint not null constraint reviews_rating_check check (rating between 1 and 5),\n\
         \x20   title text,\n\
         \x20   body text,\n\
         \x20   is_verified_purchase boolean not null default false,\n\
         \x20   created_at timestamptz not null default now()\n\
         );\n\n\
         create table support_tickets (\n\
         \x20   id bigint generated always as identity primary key,\n\
         \x20   user_id uuid not null references users(id),\n\
         \x20   assigned_admin_id uuid references users(id),\n\
         \x20   order_id uuid references orders(id),\n\
         \x20   subject text not null,\n\
         \x20   description text not null,\n\
         \x20   status ticket_status not null default 'open',\n\
         \x20   created_at timestamptz not null,\n\
         \x20   resolved_at timestamptz\n\
         );\n\n\
         create table payments (\n\
         \x20   id bigint generated always as identity primary key,\n\
         \x20   order_id uuid not null references orders(id),\n\
         \x20   processed_by_user_id uuid references users(id),\n\
         \x20   related_event_id bigint references events(id),\n\
         \x20   amount_cents integer not null,\n\
         \x20   status payment_status not null default 'pending',\n\
         \x20   gateway_response jsonb not null default '{}',\n\
         \x20   created_at timestamptz not null\n\
         );\n\n\
         create table audit_log (\n\
         \x20   id bigint generated always as identity primary key,\n\
         \x20   actor_user_id uuid references users(id),\n\
         \x20   session_id uuid references sessions(id),\n\
         \x20   event_id bigint references events(id),\n\
         \x20   action text not null,\n\
         \x20   details jsonb not null default '{}',\n\
         \x20   occurred_at timestamptz not null\n\
         );\n\n\
         -- Deliberately zero rows (see main()'s analyze block) — exercises the UI's\n\
         -- genuine empty-table state rather than the \"stats not populated yet\" one.\n\
         create table saved_reports (\n\
         \x20   id bigint generated always as identity primary key,\n\
         \x20   name text not null,\n\
         \x20   is_public boolean not null default false,\n\
         \x20   created_at timestamptz not null default now()\n\
         );\n\n\
         -- Composite primary key: inventory_counts' (warehouse_code, bin_code) FK\n\
         -- below references this pair together, never either column alone — the\n\
         -- conformance fixture for \"composite FKs omit key/references metadata\n\
         -- entirely\" (spec/protocol.md §5.4.1).\n\
         create table inventory_locations (\n\
         \x20   warehouse_code varchar(10) not null,\n\
         \x20   bin_code varchar(10) not null,\n\
         \x20   label text,\n\
         \x20   capacity integer not null default 100,\n\
         \x20   primary key (warehouse_code, bin_code)\n\
         );\n\n\
         -- product_id is an ordinary single-column FK (contrast with the composite\n\
         -- one below); photo is the bytea fixture.\n\
         create table inventory_counts (\n\
         \x20   id bigint generated always as identity primary key,\n\
         \x20   warehouse_code varchar(10) not null,\n\
         \x20   bin_code varchar(10) not null,\n\
         \x20   product_id bigint references products(id),\n\
         \x20   quantity integer not null,\n\
         \x20   photo bytea,\n\
         \x20   counted_at timestamptz not null default now(),\n\
         \x20   foreign key (warehouse_code, bin_code) references inventory_locations(warehouse_code, bin_code)\n\
         );\n\n\
         -- Deliberately never ANALYZEd (see main()) — the empty-common-values and\n\
         -- -1-approx_rows conformance fixture.\n\
         create table feature_flags (\n\
         \x20   id bigint generated always as identity primary key,\n\
         \x20   key text not null unique,\n\
         \x20   enabled boolean not null default true,\n\
         \x20   rollout_pct smallint,\n\
         \x20   created_at timestamptz not null default now()\n\
         );\n\n\
         -- No primary key on purpose: rows tie-break on (path, day), the shortest\n\
         -- unique key whose columns are all NOT NULL (spec/protocol.md §5.4). The\n\
         -- shorter or earlier-named nullable, partial and expression keys must be skipped.\n\
         create table page_hits (\n\
         \x20   path text not null,\n\
         \x20   day date not null,\n\
         \x20   hits integer not null,\n\
         \x20   ref_code text unique,\n\
         \x20   detail json,\n\
         \x20   unique (hits, day, path)\n\
         );\n\
         create unique index page_hits_path_day on page_hits (path, day);\n\
         create unique index page_hits_a_top on page_hits (hits) where hits > 1000000;\n\
         create unique index page_hits_a_lower_path on page_hits (lower(path), day);\n\n\
         -- Edge values of every type a filter compares in its own type: each\n\
         -- cell's text must filter back to its row (spec/protocol.md §5.4.2).\n\
         create table typed_samples (\n\
         \x20   id integer primary key,\n\
         \x20   smallint_v smallint,\n\
         \x20   integer_v integer,\n\
         \x20   bigint_v bigint,\n\
         \x20   numeric_v numeric,\n\
         \x20   real_v real,\n\
         \x20   double_v double precision,\n\
         \x20   date_v date,\n\
         \x20   timestamp_v timestamp,\n\
         \x20   timestamptz_v timestamptz,\n\
         \x20   time_v time,\n\
         \x20   timetz_v timetz\n\
         );\n\n\
         -- JSON path filter rows (spec/protocol.md §5.4.2): a JSON null, a missing\n\
         -- key, a nested object, an array, booleans, a decimal, and keys holding\n\
         -- `.`, a space, `*` and a non-ASCII letter. Row 6 never yields a value.\n\
         create table json_docs (\n\
         \x20   id integer primary key,\n\
         \x20   doc jsonb,\n\
         \x20   doc_json json\n\
         );\n\n\
         -- Conformance sentinel (conformance/runner reads this when it isn't asked\n\
         -- to apply the seed itself) — see write_conformance_meta().\n\
         create table _conformance_meta (\n\
         \x20   seed_version text not null,\n\
         \x20   dialect text not null,\n\
         \x20   checksum text not null,\n\
         \x20   generated_at timestamptz not null default now()\n\
         );\n\n",
    );
    // Structure fixtures for GET /api/tables/structure (spec/protocol.md
    // §5.10): expression, covering (INCLUDE) multi-column, partial, and
    // plain multi-column indexes. Pure DDL — draws nothing from the RNG.
    out.push_str(
        "create index users_email_lower_idx on users (lower(email));\n\
         create index users_active_login_idx on users (is_active, last_login_at) include (login_count);\n\
         create index orders_pending_idx on orders (user_id) where status = 'pending';\n\
         create index reviews_product_created_idx on reviews (product_id, created_at);\n\n",
    );
    // A deliberately partial set of `comment on` statements — most
    // tables/columns are left uncommented so the demo also exercises the
    // no-comment (absent `title=`) path, not just the happy path. Kept
    // partial across the new tables too: reviews and support_tickets get
    // comments, payments/audit_log/saved_reports don't.
    out.push_str(
        "comment on table users is 'Registered application users.';\n\
         comment on column users.metadata is \
         'Free-form per-user preferences and feature flags, stored as JSON.';\n\n\
         comment on table orders is \
         'Customer orders placed against the product catalog.';\n\
         comment on column orders.user_id is \
         'The user who placed this order.';\n\
         comment on column orders.discount_pct is \
         'Percentage discount applied at checkout, if any.';\n\n\
         comment on table sessions is \
         'Login sessions, one row per device/browser session.';\n\n\
         comment on table reviews is \
         'Product reviews left by users, optionally tied to a verified order.';\n\n\
         comment on table support_tickets is \
         'Customer support tickets, optionally assigned to a staff user.';\n\
         comment on column support_tickets.description is \
         'Full ticket body as submitted by the customer.';\n\n\
         comment on table _conformance_meta is \
         'Conformance-suite sentinel row; not part of the application schema.';\n\n",
    );
    write_warehouse_schema(out);
}

/// A fulfillment subsystem in its own schema, referencing `public` — the
/// cross-schema-FK fixture. Two distinct shapes: `shipments.order_id` is a
/// lone, required FK crossing into `public`; `shipment_events` carries both
/// a same-schema FK (`shipment_id`) and a nullable cross-schema one
/// (`handled_by_user_id`) on the same row, so a query that only handles
/// same-schema FKs can't accidentally pass by coincidence. Must be created
/// after `public`'s tables above, since it references them.
fn write_warehouse_schema(out: &mut String) {
    out.push_str(
        "create schema warehouse;\n\n\
         create table warehouse.carriers (\n\
         \x20   id bigint generated always as identity primary key,\n\
         \x20   name text not null unique,\n\
         \x20   contact_email text,\n\
         \x20   is_active boolean not null default true\n\
         );\n\n\
         create table warehouse.shipments (\n\
         \x20   id bigint generated always as identity primary key,\n\
         \x20   order_id uuid not null references public.orders(id),\n\
         \x20   carrier_id bigint references warehouse.carriers(id),\n\
         \x20   tracking_number varchar(30) not null,\n\
         \x20   status varchar(20) not null,\n\
         \x20   shipped_at timestamptz not null,\n\
         \x20   delivered_at timestamptz\n\
         );\n\n\
         create table warehouse.shipment_events (\n\
         \x20   id bigint generated always as identity primary key,\n\
         \x20   shipment_id bigint not null references warehouse.shipments(id),\n\
         \x20   handled_by_user_id uuid references public.users(id),\n\
         \x20   event_type varchar(30) not null,\n\
         \x20   occurred_at timestamptz not null,\n\
         \x20   notes text\n\
         );\n\n\
         create table warehouse.users (\n\
         \x20   id bigint generated always as identity primary key,\n\
         \x20   username text not null unique,\n\
         \x20   shift varchar(10) not null\n\
         );\n\n\
         comment on table warehouse.shipments is \
         'Outbound shipments fulfilling orders placed in the public schema.';\n\
         comment on table warehouse.users is \
         'Warehouse floor accounts; not the same table as public.users.';\n\n",
    );
}

struct GenUser {
    id: Uuid,
    email: String,
    full_name: String,
    age: Option<u8>,
    is_active: bool,
    login_count: u32,
    metadata: String, // pre-built JSON text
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
            let theme = if rng.random_bool(0.5) { "dark" } else { "light" };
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

fn write_users(out: &mut String, users: &[GenUser]) {
    out.push_str("insert into users (id, email, full_name, age, is_active, login_count, metadata, last_login_at, created_at) values\n");
    for (i, u) in users.iter().enumerate() {
        let age = u.age.map(|a| a.to_string()).unwrap_or_else(|| "NULL".into());
        let last_login = match u.last_login_offset_mins {
            Some(mins) => ts_minus_mins(mins),
            None => "NULL".into(),
        };
        let sep = if i + 1 == users.len() { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ('{id}', {email}, {name}, {age}, {active}, {logins}, '{meta}'::jsonb, {last_login}, {created}){sep}",
            id = u.id,
            email = q(&u.email),
            name = q(&u.full_name),
            active = u.is_active,
            logins = u.login_count,
            meta = u.metadata.replace('\'', "''"),
            created = ts_minus_days(u.created_offset_days),
        )
        .unwrap();
    }
}

struct GenOrder {
    id: Uuid,
    user_id: Uuid,
    status: &'static str,
    total_cents: i32,
    discount_pct: Option<f64>,
    tags: Option<Vec<&'static str>>,
    line_items: Vec<String>, // pre-built JSON object text per item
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

fn write_orders(out: &mut String, orders: &[GenOrder]) {
    out.push_str("insert into orders (id, user_id, status, total_cents, discount_pct, tags, line_items, created_at) values\n");
    let n = orders.len();
    for (i, o) in orders.iter().enumerate() {
        let discount_sql = o
            .discount_pct
            .map(|d| format!("{d:.2}"))
            .unwrap_or_else(|| "NULL".into());
        let tags_sql = match &o.tags {
            Some(t) => format!(
                "array[{}]",
                t.iter().map(|s| q(s)).collect::<Vec<_>>().join(", ")
            ),
            None => "NULL".into(),
        };
        let items_sql = format!("'[{}]'::jsonb", o.line_items.join(", "));
        let sep = if i + 1 == n { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ('{id}', '{user_id}', '{status}', {total_cents}, {discount_sql}, {tags_sql}, {items_sql}, {created}){sep}",
            id = o.id,
            user_id = o.user_id,
            status = o.status,
            total_cents = o.total_cents,
            created = ts_minus_mins(o.created_offset_mins),
        )
        .unwrap();
    }
}

/// `order_extra` — the PK+FK conformance fixture (see write_schema): each
/// row's `order_id` is both its own primary key and an FK into
/// `orders(id)`. Only a fraction of orders get one, same "not every FK is
/// populated" shape as reviews'/support_tickets' order_id.
fn gen_and_write_order_extra(out: &mut String, rng: &mut StdRng, orders: &[GenOrder]) {
    let messages = [
        "Happy birthday!",
        "Congrats on the new place.",
        "Thanks for everything.",
        "Enjoy!",
    ];
    let mut rows: Vec<(Uuid, Option<&str>, bool)> = Vec::new();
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
        rows.push((o.id, message, is_gift));
    }
    if rows.is_empty() {
        return;
    }
    out.push_str("insert into order_extra (order_id, gift_message, is_gift) values\n");
    let n = rows.len();
    for (i, (order_id, message, is_gift)) in rows.iter().enumerate() {
        let message_sql = message.map(|m| q(m)).unwrap_or_else(|| "NULL".into());
        let sep = if i + 1 == n { ";\n\n" } else { ",\n" };
        write!(out, "    ('{order_id}', {message_sql}, {is_gift}){sep}").unwrap();
    }
}

fn write_products(out: &mut String, rng: &mut StdRng) {
    let categories: [(&str, &str, &[&str]); 5] = [
        ("electronics", "ELEC", &["Mouse", "Keyboard", "Monitor", "Webcam", "Speaker", "Charger", "Router", "Headphones"]),
        ("books", "BOOK", &["Programming Guide", "Design Handbook", "Field Notes", "Reference Manual", "Anthology"]),
        ("home", "HOME", &["Mug", "Desk Lamp", "Blanket", "Organizer", "Candle", "Planter"]),
        ("toys", "TOYS", &["Building Blocks", "Puzzle", "Action Figure", "Board Game", "Plush Toy"]),
        ("apparel", "APRL", &["Socks", "Jacket", "Tote Bag", "Cap", "Scarf", "Gloves"]),
    ];
    let mut counters = [1000u32; 5];

    out.push_str("insert into products (sku, name, category, price, weight_kg, in_stock, description, created_on) values\n");
    for i in 0..PRODUCT_COUNT {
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

        let weight_sql = weight
            .map(|w| format!("{w:.2}"))
            .unwrap_or_else(|| "NULL".into());
        let desc_sql = description.map(|d| q(&d)).unwrap_or_else(|| "NULL".into());
        let sep = if i + 1 == PRODUCT_COUNT { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ({sku}, {name}, {category}, {price:.2}, {weight_sql}, {in_stock}, {desc_sql}, {created}){sep}",
            sku = q(&sku),
            name = q(&name),
            category = q(category),
            created = date_minus_days(created_days_ago),
        )
        .unwrap();
    }
}

fn write_events(out: &mut String, rng: &mut StdRng, users: &[GenUser]) {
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
    let paths = ["/app/dashboard", "/app/settings", "/app/billing", "/app/profile", "/app/search"];

    out.push_str("insert into events (user_id, event_type, payload, ip_address, duration_ms, occurred_at, is_test) values\n");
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
            Some(rng.random_range(5..5000))
        };
        let occurred_mins_ago = rng.random_range(1..130_000);
        let is_test = rng.random_bool(0.05);

        let user_sql = user_id
            .map(|id| format!("'{id}'"))
            .unwrap_or_else(|| "NULL".into());
        let duration_sql = duration
            .map(|d| d.to_string())
            .unwrap_or_else(|| "NULL".into());
        let payload = format!(r#"'{{"path": "{path}", "n": {i}}}'::jsonb"#);
        let sep = if i + 1 == EVENT_COUNT { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ({user_sql}, {et}, {payload}, {ip_sql}::inet, {duration_sql}, {occurred}, {is_test}){sep}",
            et = q(event_type),
            ip_sql = q(&ip),
            occurred = ts_minus_mins(occurred_mins_ago),
        )
        .unwrap();
    }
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
        // started far enough in the past that a plausible session length still lands >= 0.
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

fn write_sessions(out: &mut String, sessions: &[GenSession]) {
    out.push_str("insert into sessions (id, user_id, device_type, user_agent, ip_address, started_at, ended_at) values\n");
    let n = sessions.len();
    for (i, s) in sessions.iter().enumerate() {
        let ended_sql = s
            .ended_offset_mins
            .map(ts_minus_mins)
            .unwrap_or_else(|| "NULL".into());
        let sep = if i + 1 == n { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ('{id}', '{user_id}', {device}, {ua}, {ip}::inet, {started}, {ended_sql}){sep}",
            id = s.id,
            user_id = s.user_id,
            device = q(s.device),
            ua = q(s.user_agent),
            ip = q(&s.ip),
            started = ts_minus_mins(s.started_offset_mins),
        )
        .unwrap();
    }
}

/// `reviews` — one of the two "tens of thousands of rows" tables. Iterates
/// products × a random number of reviewers per product so the total lands
/// in [10_000, 20_000] regardless of the specific RNG draws (80 products ×
/// [130, 220] reviews each = [10_400, 17_600]). Three single-column FKs:
/// user_id -> users, product_id -> products, order_id -> orders (nullable
/// "verified purchase" — when set, it's always one of *that same user's*
/// own orders, never an arbitrary order, so FK navigation from a review
/// lands somewhere semantically sensible).
fn write_reviews(
    out: &mut String,
    rng: &mut StdRng,
    users: &[GenUser],
    orders_by_user: &HashMap<Uuid, Vec<Uuid>>,
) {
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

    struct Row {
        user_id: Uuid,
        product_id: i64,
        order_id: Option<Uuid>,
        rating: i16,
        title: Option<&'static str>,
        body: Option<String>,
        verified: bool,
        created_offset_mins: u32,
    }

    let mut rows: Vec<Row> = Vec::new();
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
            rows.push(Row {
                user_id: user.id,
                product_id,
                order_id,
                rating,
                title,
                body,
                verified,
                created_offset_mins,
            });
        }
    }

    out.push_str(
        "insert into reviews \
         (user_id, product_id, order_id, rating, title, body, is_verified_purchase, created_at) values\n",
    );
    let n = rows.len();
    for (i, r) in rows.iter().enumerate() {
        let order_sql = uuid_sql(r.order_id);
        let title_sql = r.title.map(q).unwrap_or_else(|| "NULL".into());
        let body_sql = r.body.as_ref().map(|b| q(b)).unwrap_or_else(|| "NULL".into());
        let sep = if i + 1 == n { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ('{user_id}', {product_id}, {order_sql}, {rating}, {title_sql}, {body_sql}, {verified}, {created}){sep}",
            user_id = r.user_id,
            product_id = r.product_id,
            rating = r.rating,
            verified = r.verified,
            created = ts_minus_mins(r.created_offset_mins),
        )
        .unwrap();
    }
}

/// `support_tickets` — a few hundred rows, not a bulk table. Three
/// single-column FKs: user_id -> users (the customer), assigned_admin_id ->
/// users (nullable — deliberately a *second*, distinct FK column to the
/// same target table, to exercise the FK-icon/navigation logic for two
/// columns pointing at one table), order_id -> orders (nullable, and when
/// set always one of that ticket's own user's orders). Every 4th ticket
/// gets a guaranteed multi-paragraph (3-6 paragraph) description — the
/// gap-#2 "large text value" fixture — the rest get a single short
/// paragraph.
fn write_support_tickets(
    out: &mut String,
    rng: &mut StdRng,
    users: &[GenUser],
    staff_users: &[&GenUser],
    orders_by_user: &HashMap<Uuid, Vec<Uuid>>,
) {
    let statuses = ["open", "open", "in_progress", "resolved", "resolved", "closed"];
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

    out.push_str(
        "insert into support_tickets \
         (user_id, assigned_admin_id, order_id, subject, description, status, created_at, resolved_at) values\n",
    );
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

        let assigned_sql = uuid_sql(assigned);
        let order_sql = uuid_sql(order_id);
        let resolved_sql = resolved_offset_mins
            .map(ts_minus_mins)
            .unwrap_or_else(|| "NULL".into());
        let sep = if i + 1 == SUPPORT_TICKET_COUNT { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ('{user_id}', {assigned_sql}, {order_sql}, {subject}, {description}, {status}, {created}, {resolved_sql}){sep}",
            user_id = user.id,
            subject = q(subject),
            description = q(&description),
            status = q(status),
            created = ts_minus_mins(created_offset_mins),
        )
        .unwrap();
    }
}

/// Small, flat `gateway_response` — the common case.
fn small_gateway_response(rng: &mut StdRng) -> String {
    let gateway = *["stripe", "braintree", "adyen"].choose(rng).unwrap();
    let txn_id: u64 = rng.random_range(100_000_000..999_999_999);
    format!(r#"{{"gateway": "{gateway}", "transaction_id": "txn_{txn_id}"}}"#)
}

/// Large/deeply-nested `gateway_response` — the gap-#2 fixture, used for a
/// deterministic subset of `payments` rows (failed charges and refunds).
/// Multiple nesting levels (`risk.review`), an array of objects
/// (`attempts`), ~15-20 total keys.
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
            format!(r#"{{"attempt": {}, "code": "{code}", "at_offset_mins": {at_offset}}}"#, n + 1)
        })
        .collect();

    format!(
        r#"{{"gateway": "{gateway}", "transaction_id": "txn_{txn_id}", "risk": {{"score": {score}, "flags": ["velocity", "mismatched_cvv"], "review": {{"required": {required}, "reviewer": null}}}}, "attempts": [{attempts_joined}], "billing_address": {{"country": "{country}", "postal_code": "{postal}"}}, "raw": {{"processor_ref": "ref_{procref}", "network": "{network}", "auth_code": "{auth}"}}}}"#,
        attempts_joined = attempts.join(", "),
    )
}

/// `payments` — roughly tracks `orders` volume (mostly 1 payment per
/// order): pending orders sometimes have none yet, refunded orders get a
/// second row for the refund transaction itself. Three single-column FKs:
/// order_id -> orders, processed_by_user_id -> users (nullable, a staff
/// user — set for most failed/refunded rows, rarely for succeeded ones),
/// related_event_id -> events (nullable). `gateway_response` is large/nested
/// (gap #2) for failed and refund rows, small/flat otherwise.
fn write_payments(out: &mut String, rng: &mut StdRng, orders: &[GenOrder], staff_users: &[&GenUser]) {
    struct Row {
        order_id: Uuid,
        processed_by: Option<Uuid>,
        related_event: Option<i64>,
        amount_cents: i32,
        status: &'static str,
        gateway_response: String,
        offset_mins: u32,
    }

    let mut rows: Vec<Row> = Vec::new();
    for o in orders {
        if o.status == "pending" && rng.random_bool(0.4) {
            continue; // no payment attempt recorded yet
        }
        let primary_status = match o.status {
            "completed" => *["succeeded", "succeeded", "succeeded", "failed"].choose(rng).unwrap(),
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
        rows.push(Row {
            order_id: o.id,
            processed_by,
            related_event,
            amount_cents: o.total_cents,
            status: primary_status,
            gateway_response,
            offset_mins: primary_offset,
        });

        if o.status == "refunded" {
            let refund_gap = rng.random_range(1..1000).min(primary_offset);
            let refund_offset = primary_offset - refund_gap;
            let refund_processed_by = if !staff_users.is_empty() {
                Some(staff_users.choose(rng).unwrap().id)
            } else {
                None
            };
            rows.push(Row {
                order_id: o.id,
                processed_by: refund_processed_by,
                related_event,
                amount_cents: -o.total_cents,
                status: "refunded",
                gateway_response: large_gateway_response(rng),
                offset_mins: refund_offset,
            });
        }
    }

    out.push_str(
        "insert into payments \
         (order_id, processed_by_user_id, related_event_id, amount_cents, status, gateway_response, created_at) values\n",
    );
    let n = rows.len();
    for (i, r) in rows.iter().enumerate() {
        let processed_sql = uuid_sql(r.processed_by);
        let event_sql = int_sql(r.related_event);
        let sep = if i + 1 == n { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ('{order_id}', {processed_sql}, {event_sql}, {amount}, {status_sql}, '{gateway}'::jsonb, {created}){sep}",
            order_id = r.order_id,
            amount = r.amount_cents,
            status_sql = q(r.status),
            gateway = r.gateway_response.replace('\'', "''"),
            created = ts_minus_mins(r.offset_mins),
        )
        .unwrap();
    }
}

/// `audit_log` — the other "tens of thousands" table. All three FKs
/// (actor_user_id -> users, session_id -> sessions, event_id -> events) are
/// nullable: real audit logs have plenty of system-initiated entries with
/// no human actor, no session, and no associated event.
fn write_audit_log(out: &mut String, rng: &mut StdRng, users: &[GenUser], sessions: &[GenSession]) {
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

    out.push_str("insert into audit_log (actor_user_id, session_id, event_id, action, details, occurred_at) values\n");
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

        let actor_sql = uuid_sql(actor);
        let session_sql = uuid_sql(session);
        let event_sql = int_sql(event);
        let sep = if i + 1 == AUDIT_LOG_COUNT { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ({actor_sql}, {session_sql}, {event_sql}, {action_sql}, '{{\"seq\": {i}}}'::jsonb, {occurred}){sep}",
            action_sql = q(action),
            occurred = ts_minus_mins(occurred_offset_mins),
        )
        .unwrap();
    }
}

/// `inventory_locations` — the composite-primary-key half of the composite-FK
/// fixture. Two warehouses of four bins each; returns the generated
/// `(warehouse_code, bin_code)` pairs so `write_inventory_counts` can pick
/// real ones.
const INVENTORY_LOCATIONS_WRITE_ORDER: [usize; 8] = [6, 0, 4, 3, 1, 7, 5, 2];

fn write_inventory_locations(out: &mut String, rng: &mut StdRng) -> Vec<(String, String)> {
    let warehouses = ["WH1", "WH2"];
    let mut pairs = Vec::new();
    for wh in warehouses {
        for bin_n in 1..=4 {
            pairs.push((wh.to_string(), format!("A{bin_n:02}")));
        }
    }

    let rows: Vec<String> = pairs
        .iter()
        .map(|(wh, bin)| {
            let label = if rng.random_bool(0.7) {
                q(&format!("Aisle {bin} — {wh}"))
            } else {
                "NULL".into()
            };
            let capacity = rng.random_range(20..500);
            format!("    ({}, {}, {label}, {capacity})", q(wh), q(bin))
        })
        .collect();
    // Written out of key order, so storage order differs from the
    // `(warehouse_code, bin_code)` order a request with no sort must return.
    let written: Vec<&str> = INVENTORY_LOCATIONS_WRITE_ORDER
        .iter()
        .map(|&i| rows[i].as_str())
        .collect();
    out.push_str("insert into inventory_locations (warehouse_code, bin_code, label, capacity) values\n");
    out.push_str(&written.join(",\n"));
    out.push_str(";\n\n");
    pairs
}

/// `inventory_counts` — the composite-FK-*referencing* half: `(warehouse_code,
/// bin_code)` together reference `inventory_locations`, so the conformance
/// suite can assert those two columns carry no `key`/`references` metadata
/// (`spec/protocol.md` §5.4.1), while `product_id` (an ordinary single-column
/// FK on the same table) does. `photo` is the `bytea` fixture — populated on
/// roughly a third of rows, a few bytes of RNG output each.
fn write_inventory_counts(out: &mut String, rng: &mut StdRng, locations: &[(String, String)]) {
    out.push_str(
        "insert into inventory_counts \
         (warehouse_code, bin_code, product_id, quantity, photo, counted_at) values\n",
    );
    for i in 0..INVENTORY_COUNT_ROWS {
        let (wh, bin) = locations.choose(rng).unwrap();
        let product_id = rng.random_range(1..=(PRODUCT_COUNT as i64));
        let quantity = rng.random_range(0..2000);
        let photo = if rng.random_bool(0.3) {
            let len = rng.random_range(4..12);
            let mut bytes = vec![0u8; len];
            rng.fill(bytes.as_mut_slice());
            Some(bytes)
        } else {
            None
        };
        let counted_offset_days = rng.random_range(0..200);
        let sep = if i + 1 == INVENTORY_COUNT_ROWS { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ({}, {}, {product_id}, {quantity}, {}, {}){sep}",
            q(wh),
            q(bin),
            bytea_sql(photo.as_deref()),
            ts_minus_days(counted_offset_days),
        )
        .unwrap();
    }
}

/// `page_hits` — inserted out of `(path, day)` order, so storage order
/// differs from the order §5.4's tie-break must produce. `hits` repeats, and
/// `ref_code` sorts `/home` before `/docs`, so tie-breaking on the wrong key shows.
fn write_page_hits(out: &mut String) {
    out.push_str(PAGE_HITS_INSERT);
}

const PAGE_HITS_INSERT: &str = "insert into page_hits (path, day, hits, ref_code, detail) values\n\
    \x20   ('/pricing', '2026-07-03', 41, null, '{\"ms\": 41}'),\n\
    \x20   ('/docs', '2026-07-02', 12, 'b', '{\"ms\": 12}'),\n\
    \x20   ('/pricing', '2026-07-01', 12, null, null),\n\
    \x20   ('/docs', '2026-07-03', 30, null, '{\"ms\": 30}'),\n\
    \x20   ('/home', '2026-07-02', 8, 'a', '{\"ms\": 8}'),\n\
    \x20   ('/docs', '2026-07-01', 12, null, null),\n\
    \x20   ('/home', '2026-07-01', 30, null, '{\"ms\": 9}'),\n\
    \x20   ('/pricing', '2026-07-02', 27, null, '{\"ms\": 27}');\n\n";

fn write_typed_samples(out: &mut String) {
    out.push_str(TYPED_SAMPLES_INSERT);
}

const TYPED_SAMPLES_INSERT: &str = "insert into typed_samples values\n\
    \x20   (1, -32768, -2147483648, -9223372036854775808, -1234567890123456789012345678901234567890.5, '-3.4028235e38', '-1.7976931348623157e308', '0001-01-01 BC', '4713-01-01 00:00:00 BC', '0001-01-01 00:00:00+00 BC', '00:00:00', '00:00:00-15:59'),\n\
    \x20   (2, 32767, 2147483647, 9223372036854775807, 0.000000000000000000000000000001, '3.4028235e38', '1.7976931348623157e308', '9999-12-31', '9999-12-31 23:59:59.999999', '9999-12-31 23:59:59.999999+00', '23:59:59.999999', '23:59:59.999999+15:59'),\n\
    \x20   (3, 0, 0, 0, 'NaN', 'NaN', 'NaN', '10000-01-01', '294276-12-31 23:59:59', '2016-06-15 12:30:00+05:30', '24:00:00', '24:00:00+00'),\n\
    \x20   (4, -1, 1, -1, 'Infinity', 'Infinity', 'Infinity', 'infinity', 'infinity', 'infinity', '12:30:00.5', '10:00:00+05:30'),\n\
    \x20   (5, 1, -1, 1, '-Infinity', '-Infinity', '-Infinity', '-infinity', '-infinity', '-infinity', '00:00:00.000001', '12:00:00+00'),\n\
    \x20   (6, 7, 7, 7, 1.50, '-0', '-0', '2016-02-29', '2016-02-29 00:00:00', '1900-01-01 00:00:00+00', '09:05:00', '09:05:00-03'),\n\
    \x20   (7, 7, 7, 7, 0.1, '1e-38', '5e-324', '1970-01-01', '1970-01-01 00:00:00.123', '2038-01-19 03:14:07+00', '00:00:00', '00:00:00+00'),\n\
    \x20   (8, null, null, null, null, null, null, null, null, null, null, null);\n\n";

fn write_json_docs(out: &mut String) {
    out.push_str(JSON_DOCS_INSERT);
}

const JSON_DOCS_INSERT: &str = "insert into json_docs (id, doc, doc_json) values\n\
    \x20   (1, '{\"status\": \"failed\", \"n\": 10, \"flag\": true, \"price\": 1.50, \"nested\": {\"k\": \"V\"}, \"arr\": [{\"user id\": 42}], \"a.b\": \"dot\", \"a b\": \"space\", \"*\": \"star\", \"ü\": \"umlaut\"}', '{\"status\": \"failed\", \"n\": 10, \"flag\": true, \"price\": 1.50, \"nested\": {\"k\": \"V\"}, \"arr\": [{\"user id\": 42}], \"a.b\": \"dot\", \"a b\": \"space\", \"*\": \"star\", \"ü\": \"umlaut\"}'),\n\
    \x20   (2, '{\"status\": \"FAILED\", \"n\": 9, \"flag\": false, \"nested\": null}', '{\"status\": \"FAILED\", \"n\": 9, \"flag\": false, \"nested\": null}'),\n\
    \x20   (3, '{\"status\": null}', '{\"status\": null}'),\n\
    \x20   (4, '{}', '{}'),\n\
    \x20   (5, null, null),\n\
    \x20   (6, '\"not json\"', '\"not json\"');\n\n";

/// `feature_flags` — deliberately excluded from the `analyze` block in
/// `main()`: the conformance fixture for a table with no planner statistics
/// (`common-values` must yield an empty list, not an error; `table-counts`
/// may read back `-1`).
fn write_feature_flags(out: &mut String, rng: &mut StdRng) {
    let keys = [
        "new_dashboard",
        "beta_checkout",
        "dark_mode_default",
        "export_v2",
        "inline_editing",
        "sibling_health_badges",
    ];
    out.push_str("insert into feature_flags (key, enabled, rollout_pct, created_at) values\n");
    let n = keys.len().min(FEATURE_FLAG_COUNT);
    for (i, key) in keys.iter().take(n).enumerate() {
        let enabled = rng.random_bool(0.6);
        let rollout = if enabled {
            format!("{}", rng.random_range(0..=100))
        } else {
            "NULL".into()
        };
        let created_days_ago = rng.random_range(1..300);
        let sep = if i + 1 == n { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ({}, {enabled}, {rollout}, {}){sep}",
            q(key),
            date_minus_days(created_days_ago),
        )
        .unwrap();
    }
}

const CARRIER_NAMES: [&str; CARRIER_COUNT] = [
    "Northwind Freight",
    "BlueDart Logistics",
    "Meridian Parcel",
    "Coastal Express",
    "Ironclad Shipping",
    "Swift Relay",
];

fn write_carriers(out: &mut String, rng: &mut StdRng) {
    out.push_str("insert into warehouse.carriers (name, contact_email, is_active) values\n");
    let n = CARRIER_NAMES.len();
    for (i, name) in CARRIER_NAMES.iter().enumerate() {
        let email: String = SafeEmail().fake_with_rng(rng);
        let active = rng.random_bool(0.85);
        let sep = if i + 1 == n { ";\n\n" } else { ",\n" };
        write!(out, "    ({}, {}, {active}){sep}", q(name), q(&email)).unwrap();
    }
}

/// `warehouse.users` shares only its name and an `id` column (of another
/// type) with `public.users`, so a join naming both can tell them apart.
fn write_warehouse_users(out: &mut String) {
    out.push_str(
        "insert into warehouse.users (username, shift) values\n\
         \x20   ('dock-lead', 'early'),\n\
         \x20   ('picker-01', 'late'),\n\
         \x20   ('picker-02', 'night');\n\n",
    );
}

const SHIPMENT_STATUS_POOL: [&str; 4] = ["in_transit", "delivered", "delivered", "returned"];

/// `warehouse.shipments` — cross-schema FK shape #1: `order_id` is the lone
/// FK on this table, required, pointing at `public.orders`. Only orders that
/// weren't cancelled ship, and not every one of those does either. Returns
/// each created shipment's `shipped_at` offset (identity-id order, so index
/// 0 is id 1) for `write_shipment_events` to stay chronologically downstream
/// of it.
fn write_shipments(out: &mut String, rng: &mut StdRng, orders: &[GenOrder]) -> Vec<u32> {
    struct Row {
        order_id: Uuid,
        carrier_id: Option<i64>,
        tracking_number: String,
        status: &'static str,
        shipped_offset_mins: u32,
        delivered_offset_mins: Option<u32>,
    }

    let mut rows = Vec::new();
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
        rows.push(Row {
            order_id: o.id,
            carrier_id,
            tracking_number,
            status,
            shipped_offset_mins,
            delivered_offset_mins,
        });
    }

    out.push_str(
        "insert into warehouse.shipments \
         (order_id, carrier_id, tracking_number, status, shipped_at, delivered_at) values\n",
    );
    let n = rows.len();
    for (i, r) in rows.iter().enumerate() {
        let carrier_sql = int_sql(r.carrier_id);
        let delivered_sql = r
            .delivered_offset_mins
            .map(ts_minus_mins)
            .unwrap_or_else(|| "NULL".into());
        let sep = if i + 1 == n { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ('{order_id}', {carrier_sql}, {tracking_sql}, {status_sql}, {shipped}, {delivered_sql}){sep}",
            order_id = r.order_id,
            tracking_sql = q(&r.tracking_number),
            status_sql = q(r.status),
            shipped = ts_minus_mins(r.shipped_offset_mins),
        )
        .unwrap();
    }

    rows.iter().map(|r| r.shipped_offset_mins).collect()
}

const SHIPMENT_EVENT_TYPES: [&str; 6] = [
    "label_created",
    "picked_up",
    "in_transit",
    "out_for_delivery",
    "delivered",
    "exception",
];

/// `warehouse.shipment_events` — cross-schema FK shape #2: this table
/// carries a same-schema FK (`shipment_id` -> `warehouse.shipments`) and a
/// nullable cross-schema one (`handled_by_user_id` -> `public.users`) side
/// by side, so a key-metadata query that only handles same-schema FKs can't
/// pass this fixture by coincidence.
fn write_shipment_events(
    out: &mut String,
    rng: &mut StdRng,
    shipped_offsets_mins: &[u32],
    staff_users: &[&GenUser],
) {
    struct Row {
        shipment_id: i64,
        handled_by: Option<Uuid>,
        event_type: &'static str,
        occurred_offset_mins: u32,
        notes: Option<String>,
    }

    let mut rows = Vec::new();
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
            rows.push(Row {
                shipment_id,
                handled_by,
                event_type,
                occurred_offset_mins,
                notes,
            });
        }
    }

    out.push_str(
        "insert into warehouse.shipment_events \
         (shipment_id, handled_by_user_id, event_type, occurred_at, notes) values\n",
    );
    let n = rows.len();
    for (i, r) in rows.iter().enumerate() {
        let handled_sql = uuid_sql(r.handled_by);
        let notes_sql = r.notes.as_ref().map(|n| q(n)).unwrap_or_else(|| "NULL".into());
        let sep = if i + 1 == n { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ({shipment_id}, {handled_sql}, {event_sql}, {occurred}, {notes_sql}){sep}",
            shipment_id = r.shipment_id,
            event_sql = q(r.event_type),
            occurred = ts_minus_mins(r.occurred_offset_mins),
        )
        .unwrap();
    }
}

/// Appends the `_conformance_meta` sentinel row. `checksum` hashes
/// everything generated *before* this point — informational only, see
/// `fnv1a64` — so it must stay the very last thing written.
fn write_conformance_meta(out: &mut String) {
    let checksum = format!("{:016x}", fnv1a64(out));
    let version = CONFORMANCE_VERSION.trim();
    writeln!(
        out,
        "insert into _conformance_meta (seed_version, dialect, checksum) values ({}, 'postgres', {});",
        q(version),
        q(&checksum),
    )
    .unwrap();
}

// ---------------------------------------------------------------------------
// SQLite dialect
//
// A reduced translation of the Postgres seed above for `rust:demo-sqlite`:
// real multi-table data with FKs (including the composite one), not the
// conformance fixtures. Dropped entirely, since SQLite can't express them or
// they exist purely to probe Postgres-specific behavior: `other_schema` /
// `warehouse` (no schema concept), `_conformance_meta` (not a conformance
// target), `comment on` (no comment mechanism, docs/adapter-decisions.md
// §SQLite), and the `analyze` block (SqliteSource::table_counts always
// returns the -1 "no estimate" sentinel regardless — core/src/db/sqlite.rs).
// Reuses the Postgres dialect's pure data generators (`gen_users`,
// `gen_orders`, `gen_sessions`) and any `write_*` whose SQL happens to
// already be dialect-neutral (`gen_and_write_order_extra`,
// `write_inventory_locations` — no jsonb/array/bytea/interval syntax in
// either); only functions that emit a `::cast`, `array[...]`, or a Postgres
// `interval`/enum-type literal get a `_sqlite` twin below.

/// `datetime('anchor', '-N minutes')` — SQLite's offset-from-literal
/// modifier syntax, the equivalent of Postgres's `TIMESTAMPTZ 'x' - interval`
/// used by `ts_minus_mins`.
fn sqlite_ts_minus_mins(mins: u32) -> String {
    format!("datetime('{ANCHOR_TS_SQLITE}', '-{mins} minutes')")
}

/// `datetime('anchor', '-N days')` — the sqlite equivalent of `ts_minus_days`.
fn sqlite_ts_minus_days(days: u32) -> String {
    format!("datetime('{ANCHOR_TS_SQLITE}', '-{days} days')")
}

/// `date('anchor', '-N days')` — the sqlite equivalent of `date_minus_days`.
fn sqlite_date_minus_days(days: u32) -> String {
    format!("date('{ANCHOR_DATE}', '-{days} days')")
}

/// SQLite blob literal (`X'...'`), or `NULL` — the equivalent of `bytea_sql`.
fn sqlite_blob_sql(bytes: Option<&[u8]>) -> String {
    match bytes {
        Some(b) => {
            let hex: String = b.iter().map(|byte| format!("{byte:02x}")).collect();
            format!("X'{hex}'")
        }
        None => "NULL".into(),
    }
}

fn generate_sqlite(rng: &mut StdRng) -> String {
    let mut out = String::new();

    write_header_sqlite(&mut out);
    write_schema_sqlite(&mut out);

    let users = gen_users(rng);
    write_users_sqlite(&mut out, &users);

    let orders = gen_orders(rng, &users);
    write_orders_sqlite(&mut out, &orders);
    gen_and_write_order_extra(&mut out, rng, &orders);

    write_products_sqlite(&mut out, rng);
    write_events_sqlite(&mut out, rng, &users);

    let sessions = gen_sessions(rng, &users);
    write_sessions_sqlite(&mut out, &sessions);

    let mut orders_by_user: HashMap<Uuid, Vec<Uuid>> = HashMap::new();
    for o in &orders {
        orders_by_user.entry(o.user_id).or_default().push(o.id);
    }
    let staff_users: Vec<&GenUser> = users
        .iter()
        .filter(|u| STAFF_ROLES.contains(&u.role))
        .collect();

    write_reviews_sqlite(&mut out, rng, &users, &orders_by_user);
    write_support_tickets_sqlite(&mut out, rng, &users, &staff_users, &orders_by_user);
    write_payments_sqlite(&mut out, rng, &orders, &staff_users);
    write_audit_log_sqlite(&mut out, rng, &users, &sessions);

    let locations = write_inventory_locations(&mut out, rng);
    write_inventory_counts_sqlite(&mut out, rng, &locations);
    write_feature_flags_sqlite(&mut out, rng);

    out
}

fn write_header_sqlite(out: &mut String) {
    out.push_str(
        "-- GENERATED FILE — do not hand-edit.\n\
         -- Source: tools/seed-gen (`cargo run -- sqlite`), applied by `mise run rust:demo-sqlite`.\n\
         -- A reduced translation of tools/seed-gen's Postgres demo seed: SQLite has no\n\
         -- schema, enum, uuid, jsonb, array, or inet types and no COMMENT ON, so those\n\
         -- fixtures are either dropped or flattened to text/blob columns. Real multi-table\n\
         -- data with FKs, including one composite FK, for exercising the SQLite DbSource —\n\
         -- not a conformance fixture. Idempotent (drops first).\n\n\
         drop table if exists feature_flags;\n\
         drop table if exists inventory_counts;\n\
         drop table if exists inventory_locations;\n\
         drop table if exists audit_log;\n\
         drop table if exists payments;\n\
         drop table if exists support_tickets;\n\
         drop table if exists reviews;\n\
         drop table if exists sessions;\n\
         drop table if exists events;\n\
         drop table if exists order_extra;\n\
         drop table if exists orders;\n\
         drop table if exists products;\n\
         drop table if exists users;\n\n",
    );
}

fn write_schema_sqlite(out: &mut String) {
    out.push_str(
        "create table users (\n\
         \x20   id text primary key default (lower(hex(randomblob(16)))),\n\
         \x20   email text not null unique,\n\
         \x20   full_name text not null,\n\
         \x20   age integer,\n\
         \x20   is_active integer not null default 1,\n\
         \x20   login_count integer not null default 0,\n\
         \x20   metadata text not null default '{}',\n\
         \x20   last_login_at text,\n\
         \x20   created_at text not null default (datetime('now'))\n\
         );\n\n\
         create table orders (\n\
         \x20   id text primary key default (lower(hex(randomblob(16)))),\n\
         \x20   user_id text not null references users(id),\n\
         \x20   status text not null default 'pending' \
         check (status in ('pending', 'completed', 'cancelled', 'refunded')),\n\
         \x20   total_cents integer not null,\n\
         \x20   discount_pct numeric(5,2),\n\
         \x20   tags text,\n\
         \x20   line_items text not null default '[]',\n\
         \x20   created_at text not null default (datetime('now'))\n\
         );\n\n\
         -- 1:1 detail table: order_id is both this table's own PK and an FK into orders(id).\n\
         create table order_extra (\n\
         \x20   order_id text primary key references orders(id),\n\
         \x20   gift_message text,\n\
         \x20   is_gift integer not null default 0,\n\
         \x20   created_at text not null default (datetime('now'))\n\
         );\n\n\
         create table products (\n\
         \x20   id integer primary key autoincrement,\n\
         \x20   sku varchar(20) not null unique,\n\
         \x20   name text not null,\n\
         \x20   category text not null \
         check (category in ('electronics', 'books', 'home', 'toys', 'apparel')),\n\
         \x20   price numeric(10,2) not null,\n\
         \x20   weight_kg real,\n\
         \x20   in_stock integer not null default 1,\n\
         \x20   description text,\n\
         \x20   created_on text not null default (date('now'))\n\
         );\n\n\
         create table events (\n\
         \x20   id integer primary key autoincrement,\n\
         \x20   user_id text references users(id),\n\
         \x20   event_type text not null,\n\
         \x20   payload text not null default '{}',\n\
         \x20   ip_address text,\n\
         \x20   duration_ms integer,\n\
         \x20   occurred_at text not null default (datetime('now')),\n\
         \x20   is_test integer not null default 0\n\
         );\n\n\
         create table sessions (\n\
         \x20   id text primary key default (lower(hex(randomblob(16)))),\n\
         \x20   user_id text not null references users(id),\n\
         \x20   device_type varchar(20) not null,\n\
         \x20   user_agent text not null,\n\
         \x20   ip_address text,\n\
         \x20   started_at text not null,\n\
         \x20   ended_at text\n\
         );\n\n\
         create table reviews (\n\
         \x20   id integer primary key autoincrement,\n\
         \x20   user_id text not null references users(id),\n\
         \x20   product_id integer not null references products(id),\n\
         \x20   order_id text references orders(id),\n\
         \x20   rating integer not null,\n\
         \x20   title text,\n\
         \x20   body text,\n\
         \x20   is_verified_purchase integer not null default 0,\n\
         \x20   created_at text not null default (datetime('now'))\n\
         );\n\n\
         create table support_tickets (\n\
         \x20   id integer primary key autoincrement,\n\
         \x20   user_id text not null references users(id),\n\
         \x20   assigned_admin_id text references users(id),\n\
         \x20   order_id text references orders(id),\n\
         \x20   subject text not null,\n\
         \x20   description text not null,\n\
         \x20   status text not null default 'open' \
         check (status in ('open', 'in_progress', 'resolved', 'closed')),\n\
         \x20   created_at text not null,\n\
         \x20   resolved_at text\n\
         );\n\n\
         create table payments (\n\
         \x20   id integer primary key autoincrement,\n\
         \x20   order_id text not null references orders(id),\n\
         \x20   processed_by_user_id text references users(id),\n\
         \x20   related_event_id integer references events(id),\n\
         \x20   amount_cents integer not null,\n\
         \x20   status text not null default 'pending' \
         check (status in ('pending', 'succeeded', 'failed', 'refunded')),\n\
         \x20   gateway_response text not null default '{}',\n\
         \x20   created_at text not null\n\
         );\n\n\
         create table audit_log (\n\
         \x20   id integer primary key autoincrement,\n\
         \x20   actor_user_id text references users(id),\n\
         \x20   session_id text references sessions(id),\n\
         \x20   event_id integer references events(id),\n\
         \x20   action text not null,\n\
         \x20   details text not null default '{}',\n\
         \x20   occurred_at text not null\n\
         );\n\n\
         -- Composite primary key: inventory_counts' (warehouse_code, bin_code) FK\n\
         -- below references this pair together, never either column alone.\n\
         create table inventory_locations (\n\
         \x20   warehouse_code varchar(10) not null,\n\
         \x20   bin_code varchar(10) not null,\n\
         \x20   label text,\n\
         \x20   capacity integer not null default 100,\n\
         \x20   primary key (warehouse_code, bin_code)\n\
         );\n\n\
         -- product_id is an ordinary single-column FK (contrast with the composite\n\
         -- one below); photo is the blob fixture.\n\
         create table inventory_counts (\n\
         \x20   id integer primary key autoincrement,\n\
         \x20   warehouse_code varchar(10) not null,\n\
         \x20   bin_code varchar(10) not null,\n\
         \x20   product_id integer references products(id),\n\
         \x20   quantity integer not null,\n\
         \x20   photo blob,\n\
         \x20   counted_at text not null default (datetime('now')),\n\
         \x20   foreign key (warehouse_code, bin_code) references inventory_locations(warehouse_code, bin_code)\n\
         );\n\n\
         create table feature_flags (\n\
         \x20   id integer primary key autoincrement,\n\
         \x20   key text not null unique,\n\
         \x20   enabled integer not null default 1,\n\
         \x20   rollout_pct integer,\n\
         \x20   created_at text not null default (datetime('now'))\n\
         );\n\n",
    );
}

fn write_users_sqlite(out: &mut String, users: &[GenUser]) {
    out.push_str("insert into users (id, email, full_name, age, is_active, login_count, metadata, last_login_at, created_at) values\n");
    for (i, u) in users.iter().enumerate() {
        let age = u.age.map(|a| a.to_string()).unwrap_or_else(|| "NULL".into());
        let last_login = match u.last_login_offset_mins {
            Some(mins) => sqlite_ts_minus_mins(mins),
            None => "NULL".into(),
        };
        let sep = if i + 1 == users.len() { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ('{id}', {email}, {name}, {age}, {active}, {logins}, {meta}, {last_login}, {created}){sep}",
            id = u.id,
            email = q(&u.email),
            name = q(&u.full_name),
            active = u.is_active,
            logins = u.login_count,
            meta = q(&u.metadata),
            created = sqlite_ts_minus_days(u.created_offset_days),
        )
        .unwrap();
    }
}

fn write_orders_sqlite(out: &mut String, orders: &[GenOrder]) {
    out.push_str("insert into orders (id, user_id, status, total_cents, discount_pct, tags, line_items, created_at) values\n");
    let n = orders.len();
    for (i, o) in orders.iter().enumerate() {
        let discount_sql = o
            .discount_pct
            .map(|d| format!("{d:.2}"))
            .unwrap_or_else(|| "NULL".into());
        let tags_sql = match &o.tags {
            Some(t) => q(&format!(
                "[{}]",
                t.iter().map(|s| format!("\"{s}\"")).collect::<Vec<_>>().join(", ")
            )),
            None => "NULL".into(),
        };
        let items_sql = q(&format!("[{}]", o.line_items.join(", ")));
        let sep = if i + 1 == n { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ('{id}', '{user_id}', '{status}', {total_cents}, {discount_sql}, {tags_sql}, {items_sql}, {created}){sep}",
            id = o.id,
            user_id = o.user_id,
            status = o.status,
            total_cents = o.total_cents,
            created = sqlite_ts_minus_mins(o.created_offset_mins),
        )
        .unwrap();
    }
}

fn write_products_sqlite(out: &mut String, rng: &mut StdRng) {
    let categories: [(&str, &str, &[&str]); 5] = [
        ("electronics", "ELEC", &["Mouse", "Keyboard", "Monitor", "Webcam", "Speaker", "Charger", "Router", "Headphones"]),
        ("books", "BOOK", &["Programming Guide", "Design Handbook", "Field Notes", "Reference Manual", "Anthology"]),
        ("home", "HOME", &["Mug", "Desk Lamp", "Blanket", "Organizer", "Candle", "Planter"]),
        ("toys", "TOYS", &["Building Blocks", "Puzzle", "Action Figure", "Board Game", "Plush Toy"]),
        ("apparel", "APRL", &["Socks", "Jacket", "Tote Bag", "Cap", "Scarf", "Gloves"]),
    ];
    let mut counters = [1000u32; 5];

    out.push_str("insert into products (sku, name, category, price, weight_kg, in_stock, description, created_on) values\n");
    for i in 0..PRODUCT_COUNT {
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

        let weight_sql = weight
            .map(|w| format!("{w:.2}"))
            .unwrap_or_else(|| "NULL".into());
        let desc_sql = description.map(|d| q(&d)).unwrap_or_else(|| "NULL".into());
        let sep = if i + 1 == PRODUCT_COUNT { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ({sku}, {name}, {category}, {price:.2}, {weight_sql}, {in_stock}, {desc_sql}, {created}){sep}",
            sku = q(&sku),
            name = q(&name),
            category = q(category),
            created = sqlite_date_minus_days(created_days_ago),
        )
        .unwrap();
    }
}

fn write_events_sqlite(out: &mut String, rng: &mut StdRng, users: &[GenUser]) {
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
    let paths = ["/app/dashboard", "/app/settings", "/app/billing", "/app/profile", "/app/search"];

    out.push_str("insert into events (user_id, event_type, payload, ip_address, duration_ms, occurred_at, is_test) values\n");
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
            Some(rng.random_range(5..5000))
        };
        let occurred_mins_ago = rng.random_range(1..130_000);
        let is_test = rng.random_bool(0.05);

        let user_sql = user_id
            .map(|id| format!("'{id}'"))
            .unwrap_or_else(|| "NULL".into());
        let duration_sql = duration
            .map(|d| d.to_string())
            .unwrap_or_else(|| "NULL".into());
        let payload = format!(r#"'{{"path": "{path}", "n": {i}}}'"#);
        let sep = if i + 1 == EVENT_COUNT { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ({user_sql}, {et}, {payload}, {ip_sql}, {duration_sql}, {occurred}, {is_test}){sep}",
            et = q(event_type),
            ip_sql = q(&ip),
            occurred = sqlite_ts_minus_mins(occurred_mins_ago),
        )
        .unwrap();
    }
}

fn write_sessions_sqlite(out: &mut String, sessions: &[GenSession]) {
    out.push_str("insert into sessions (id, user_id, device_type, user_agent, ip_address, started_at, ended_at) values\n");
    let n = sessions.len();
    for (i, s) in sessions.iter().enumerate() {
        let ended_sql = s
            .ended_offset_mins
            .map(sqlite_ts_minus_mins)
            .unwrap_or_else(|| "NULL".into());
        let sep = if i + 1 == n { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ('{id}', '{user_id}', {device}, {ua}, {ip}, {started}, {ended_sql}){sep}",
            id = s.id,
            user_id = s.user_id,
            device = q(s.device),
            ua = q(s.user_agent),
            ip = q(&s.ip),
            started = sqlite_ts_minus_mins(s.started_offset_mins),
        )
        .unwrap();
    }
}

fn write_reviews_sqlite(
    out: &mut String,
    rng: &mut StdRng,
    users: &[GenUser],
    orders_by_user: &HashMap<Uuid, Vec<Uuid>>,
) {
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

    struct Row {
        user_id: Uuid,
        product_id: i64,
        order_id: Option<Uuid>,
        rating: i16,
        title: Option<&'static str>,
        body: Option<String>,
        verified: bool,
        created_offset_mins: u32,
    }

    let mut rows: Vec<Row> = Vec::new();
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
            rows.push(Row {
                user_id: user.id,
                product_id,
                order_id,
                rating,
                title,
                body,
                verified,
                created_offset_mins,
            });
        }
    }

    out.push_str(
        "insert into reviews \
         (user_id, product_id, order_id, rating, title, body, is_verified_purchase, created_at) values\n",
    );
    let n = rows.len();
    for (i, r) in rows.iter().enumerate() {
        let order_sql = uuid_sql(r.order_id);
        let title_sql = r.title.map(q).unwrap_or_else(|| "NULL".into());
        let body_sql = r.body.as_ref().map(|b| q(b)).unwrap_or_else(|| "NULL".into());
        let sep = if i + 1 == n { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ('{user_id}', {product_id}, {order_sql}, {rating}, {title_sql}, {body_sql}, {verified}, {created}){sep}",
            user_id = r.user_id,
            product_id = r.product_id,
            rating = r.rating,
            verified = r.verified,
            created = sqlite_ts_minus_mins(r.created_offset_mins),
        )
        .unwrap();
    }
}

fn write_support_tickets_sqlite(
    out: &mut String,
    rng: &mut StdRng,
    users: &[GenUser],
    staff_users: &[&GenUser],
    orders_by_user: &HashMap<Uuid, Vec<Uuid>>,
) {
    let statuses = ["open", "open", "in_progress", "resolved", "resolved", "closed"];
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

    out.push_str(
        "insert into support_tickets \
         (user_id, assigned_admin_id, order_id, subject, description, status, created_at, resolved_at) values\n",
    );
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

        let assigned_sql = uuid_sql(assigned);
        let order_sql = uuid_sql(order_id);
        let resolved_sql = resolved_offset_mins
            .map(sqlite_ts_minus_mins)
            .unwrap_or_else(|| "NULL".into());
        let sep = if i + 1 == SUPPORT_TICKET_COUNT { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ('{user_id}', {assigned_sql}, {order_sql}, {subject}, {description}, {status}, {created}, {resolved_sql}){sep}",
            user_id = user.id,
            subject = q(subject),
            description = q(&description),
            status = q(status),
            created = sqlite_ts_minus_mins(created_offset_mins),
        )
        .unwrap();
    }
}

fn write_payments_sqlite(out: &mut String, rng: &mut StdRng, orders: &[GenOrder], staff_users: &[&GenUser]) {
    struct Row {
        order_id: Uuid,
        processed_by: Option<Uuid>,
        related_event: Option<i64>,
        amount_cents: i32,
        status: &'static str,
        gateway_response: String,
        offset_mins: u32,
    }

    let mut rows: Vec<Row> = Vec::new();
    for o in orders {
        if o.status == "pending" && rng.random_bool(0.4) {
            continue; // no payment attempt recorded yet
        }
        let primary_status = match o.status {
            "completed" => *["succeeded", "succeeded", "succeeded", "failed"].choose(rng).unwrap(),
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
        rows.push(Row {
            order_id: o.id,
            processed_by,
            related_event,
            amount_cents: o.total_cents,
            status: primary_status,
            gateway_response,
            offset_mins: primary_offset,
        });

        if o.status == "refunded" {
            let refund_gap = rng.random_range(1..1000).min(primary_offset);
            let refund_offset = primary_offset - refund_gap;
            let refund_processed_by = if !staff_users.is_empty() {
                Some(staff_users.choose(rng).unwrap().id)
            } else {
                None
            };
            rows.push(Row {
                order_id: o.id,
                processed_by: refund_processed_by,
                related_event,
                amount_cents: -o.total_cents,
                status: "refunded",
                gateway_response: large_gateway_response(rng),
                offset_mins: refund_offset,
            });
        }
    }

    out.push_str(
        "insert into payments \
         (order_id, processed_by_user_id, related_event_id, amount_cents, status, gateway_response, created_at) values\n",
    );
    let n = rows.len();
    for (i, r) in rows.iter().enumerate() {
        let processed_sql = uuid_sql(r.processed_by);
        let event_sql = int_sql(r.related_event);
        let sep = if i + 1 == n { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ('{order_id}', {processed_sql}, {event_sql}, {amount}, {status_sql}, {gateway}, {created}){sep}",
            order_id = r.order_id,
            amount = r.amount_cents,
            status_sql = q(r.status),
            gateway = q(&r.gateway_response),
            created = sqlite_ts_minus_mins(r.offset_mins),
        )
        .unwrap();
    }
}

fn write_audit_log_sqlite(out: &mut String, rng: &mut StdRng, users: &[GenUser], sessions: &[GenSession]) {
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

    out.push_str("insert into audit_log (actor_user_id, session_id, event_id, action, details, occurred_at) values\n");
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

        let actor_sql = uuid_sql(actor);
        let session_sql = uuid_sql(session);
        let event_sql = int_sql(event);
        let sep = if i + 1 == AUDIT_LOG_COUNT { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ({actor_sql}, {session_sql}, {event_sql}, {action_sql}, '{{\"seq\": {i}}}', {occurred}){sep}",
            action_sql = q(action),
            occurred = sqlite_ts_minus_mins(occurred_offset_mins),
        )
        .unwrap();
    }
}

fn write_inventory_counts_sqlite(out: &mut String, rng: &mut StdRng, locations: &[(String, String)]) {
    out.push_str(
        "insert into inventory_counts \
         (warehouse_code, bin_code, product_id, quantity, photo, counted_at) values\n",
    );
    for i in 0..INVENTORY_COUNT_ROWS {
        let (wh, bin) = locations.choose(rng).unwrap();
        let product_id = rng.random_range(1..=(PRODUCT_COUNT as i64));
        let quantity = rng.random_range(0..2000);
        let photo = if rng.random_bool(0.3) {
            let len = rng.random_range(4..12);
            let mut bytes = vec![0u8; len];
            rng.fill(bytes.as_mut_slice());
            Some(bytes)
        } else {
            None
        };
        let counted_offset_days = rng.random_range(0..200);
        let sep = if i + 1 == INVENTORY_COUNT_ROWS { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ({}, {}, {product_id}, {quantity}, {}, {}){sep}",
            q(wh),
            q(bin),
            sqlite_blob_sql(photo.as_deref()),
            sqlite_ts_minus_days(counted_offset_days),
        )
        .unwrap();
    }
}

fn write_feature_flags_sqlite(out: &mut String, rng: &mut StdRng) {
    let keys = [
        "new_dashboard",
        "beta_checkout",
        "dark_mode_default",
        "export_v2",
        "inline_editing",
        "sibling_health_badges",
    ];
    out.push_str("insert into feature_flags (key, enabled, rollout_pct, created_at) values\n");
    let n = keys.len().min(FEATURE_FLAG_COUNT);
    for (i, key) in keys.iter().take(n).enumerate() {
        let enabled = rng.random_bool(0.6);
        let rollout = if enabled {
            format!("{}", rng.random_range(0..=100))
        } else {
            "NULL".into()
        };
        let created_days_ago = rng.random_range(1..300);
        let sep = if i + 1 == n { ";\n\n" } else { ",\n" };
        write!(
            out,
            "    ({}, {enabled}, {rollout}, {}){sep}",
            q(key),
            sqlite_date_minus_days(created_days_ago),
        )
        .unwrap();
    }
}
