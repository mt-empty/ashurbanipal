// The demo sources' names, in /api/sources order (the first is the default).
// Each is seeded from seeds/<name>.sql (seeds.ts) — the demo's one data source.
export const DEMO_SOURCES = ["shop", "tracker"] as const;
export type DemoSource = (typeof DEMO_SOURCES)[number];
// The demo runs every source on Postgres (PGlite), so /api/sources reports it.
export const DEMO_ENGINE = "postgres";
