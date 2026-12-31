import * as fc from "fast-check";

// Every property file imports fc from here, so this config is set before any property runs.
// FC_SEED=<seed> FC_PATH=<path> replays a printed failure. A path fits only the property that
// printed it, so run just that test (`node --test --test-name-pattern`).
const env = process.env;
const numRuns = env.FC_RUNS ? Number(env.FC_RUNS) : 200;
if (!Number.isInteger(numRuns) || numRuns < 1)
  throw new Error(`FC_RUNS must be a positive integer, not ${env.FC_RUNS}`);
const seed = env.FC_SEED ? Number(env.FC_SEED) : undefined;
if (seed !== undefined && !Number.isInteger(seed)) throw new Error(`FC_SEED must be an integer, not ${env.FC_SEED}`);
fc.configureGlobal({
  numRuns,
  ...(seed !== undefined ? { seed } : {}),
  ...(env.FC_PATH ? { path: env.FC_PATH } : {}),
});

export { fc };

// Plain random strings almost never land on a keyword, so generators mix these in on purpose.
export function keywordSpelling(words: readonly string[]): fc.Arbitrary<string> {
  return fc
    .tuple(fc.constantFrom(...words), fc.constantFrom("upper", "lower", "mixed"))
    .map(([w, kind]) => (kind === "upper" ? w : kind === "lower" ? w.toLowerCase() : w[0] + w.slice(1).toLowerCase()));
}

// Characters where string handling usually slips: whitespace beyond ASCII, astral
// code points (two UTF-16 units), a lone surrogate, and letters whose case mapping
// changes length.
export const TRICKY_CHARS = [" ", "\t", "\n", "\u00a0", "\u2028", "é", "ß", "İ", "😀", "\ud800", "\u0000"];
