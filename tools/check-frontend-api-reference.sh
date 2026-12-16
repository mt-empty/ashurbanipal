#!/bin/sh
set -eu

# The filter operator list and the filter limits are restated in several
# places that nothing else keeps aligned:
#   - spec/openapi.yaml       — FilterCondition.op enum, the filter array's maxItems
#   - frontend/src/core/types.ts   — the FilterOp union
#   - frontend/src/features/api-reference.ts — the in-app API reference dialog
#   - frontend/src/lib/filter-dsl.ts    — FILTER_MAX_CONDITIONS
#   - frontend/src/lib/filter-tokens.ts — FILTER_OPERATORS (filter suggestions)
# spec/openapi.yaml is the source of truth for the operator set and the
# condition cap; api-reference.ts's prose must agree with its own limits
# object. Verify-only: the restatements are few and the message points at
# the exact mismatch.
#
#   check-frontend-api-reference.sh    # verify, exit 1 on drift

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)

node -e '
const fs = require("node:fs");
const path = require("node:path");
const root = process.argv[1];
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

const problems = [];
const fail = (m) => problems.push(m);

const quoted = (s) => [...(s || "").matchAll(/"([^"]*)"/g)].map((m) => m[1]);
const sortU = (a) => [...new Set(a)].sort();
const sameSet = (a, b) => {
  const x = sortU(a), y = sortU(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
};
const cap = (re, s) => (s.match(re) || [])[1];

const openapi = read("spec/openapi.yaml");
const types = read("frontend/src/core/types.ts");
const apiRef = read("frontend/src/features/api-reference.ts");
const dsl = read("frontend/src/lib/filter-dsl.ts");
const tokens = read("frontend/src/lib/filter-tokens.ts");

// ---- operator set: spec is canonical, the frontend copies must match ----
const specOps = quoted(cap(/enum:\s*(\[[^\]]*"IS NOT NULL"[^\]]*\])/, openapi));
const typeOps = quoted(cap(/export type FilterOp\s*=\s*([^;]+);/, types));
const refOps = quoted(cap(/operators:\s*(\[[^\]]*\])/, apiRef));
const tokenOps = quoted(cap(/FILTER_OPERATORS[^=]*=\s*(\[[^\]]*\])/, tokens));

if (specOps.length !== 12) fail("could not read the op enum from spec/openapi.yaml");
if (!sameSet(typeOps, specOps))
  fail(`types.ts FilterOp ${JSON.stringify(sortU(typeOps))} != spec/openapi.yaml op enum ${JSON.stringify(sortU(specOps))}`);
if (!sameSet(refOps, specOps))
  fail(`api-reference.ts operators ${JSON.stringify(sortU(refOps))} != spec/openapi.yaml op enum`);
if (!sameSet(tokenOps, specOps))
  fail(`filter-tokens.ts FILTER_OPERATORS ${JSON.stringify(sortU(tokenOps))} != spec/openapi.yaml op enum`);

// ---- condition cap: spec maxItems is canonical ----
// Anchored to the filter array schema: its maxItems must sit within 200
// chars of the items $ref to FilterItem, so an unrelated maxItems
// elsewhere in the file is not picked up.
const specMax = Number(cap(/maxItems:\s*(\d+)[\s\S]{0,200}?schemas\/FilterItem"/, openapi));
const dslMax = Number(cap(/FILTER_MAX_CONDITIONS\s*=\s*(\d+)/, dsl));
const refMax = Number(cap(/max_conditions:\s*(\d+)/, apiRef));
if (!specMax) fail("could not read maxItems from spec/openapi.yaml");
if (dslMax !== specMax) fail(`filter-dsl.ts FILTER_MAX_CONDITIONS (${dslMax}) != spec/openapi.yaml maxItems (${specMax})`);
if (refMax !== specMax) fail(`api-reference.ts limits.max_conditions (${refMax}) != spec/openapi.yaml maxItems (${specMax})`);

// ---- api-reference.ts internal: limits object vs its own prose ----
const prose = apiRef.match(/at most (\d+) conditions/);
if (!prose) fail("could not find the conditions sentence in api-reference.ts");
else if (Number(prose[1]) !== refMax)
  fail(`api-reference.ts prose says ${prose[1]} conditions, limits object says ${refMax}`);

if (problems.length) {
  for (const p of problems) console.error("drift: " + p);
  console.error("\nAlign the restated operator list / filter limits (spec/openapi.yaml is canonical for the operator set and the condition cap).");
  process.exit(1);
}
console.log("frontend api-reference: operator list and filter limits in sync");
' "$root"
