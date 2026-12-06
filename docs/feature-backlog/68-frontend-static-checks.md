# Frontend static checks: wire types, indexed access and import cycles

> **Status:** PARTIAL · **Priority:** P3 · **Area:** frontend · **Ref:** §3 shipped in PR #388 (Biome `noImportCycles`); §1 and §2 open

Make the frontend's build catch more mistakes before they run: check its
wire types against `spec/openapi.yaml`, turn on `noUncheckedIndexedAccess`,
and replace the hand-written import-cycle check with a maintained tool.

From story 31, items 1, 4 and 8. Each part can be its own PR. Do part 1
before part 2 if codegen changes the type surface.

## 1. `types.ts` ↔ `spec/openapi.yaml`: full wire-type check, or codegen

`tools/check-frontend-api-reference.sh` holds only the filter operator
list and the condition cap to `spec/openapi.yaml`. Nothing checks the
other wire types in `frontend/src/core/types.ts` (`Column`, `Row`,
`ViewData`, `StructureResponse`, …) against the OpenAPI schemas. A regex
compare is not worth it: `Column` is a three-member union, and such a
check gives false positives.

`api()` in `frontend/src/core/api.ts` returns `resp.json()` cast to `T`
with no runtime check. The schemathesis run (`conformance:schema-test`)
holds the servers to the schemas, but the frontend's side is unguarded.
The e2e mocks have the same drift ([[75-e2e-on-more-ports-engines-and-real-data]] E3).

Fix: generate `types.ts` from `openapi.yaml` at build time, or build the
check on a real OpenAPI and TypeScript parser.

## 2. `tsconfig` `noUncheckedIndexedAccess`

With the flag on, `tsc` reports 171 errors (2026-12-04), most in the join
parser and builder (`lib/join-dsl.ts`, `features/join-sql.ts`,
`lib/join-tokens.ts`, `lib/join-draft.ts`) and in node-express's
`src/join.ts`, which the demo imports.

## 3. Replace `tools/check-frontend-cycles.sh` — DONE

`frontend:lint` now runs both checks in Biome (`frontend/biome.json`):

- `suspicious/noImportCycles` checks the value-import graph. It skips
  `import type` and inline `type` specifiers, which esbuild erases, and it
  counts re-export and side-effect imports.
- A `noRestrictedImports` override on `src/**`, `!src/demo/**` rejects
  any app import of `src/demo/`.

A module that imports itself is not flagged. That cannot change
evaluation order, so it is an accepted gap.

## What "done" means

- `frontend:typecheck` fails when a type in `types.ts` drifts from
  `spec/openapi.yaml`.
- `noUncheckedIndexedAccess` is on, with no errors.
- ~~The cycle check runs on a maintained tool, skips type-only imports,
  counts re-exports and keeps the `src/demo/` boundary.~~ Done.
