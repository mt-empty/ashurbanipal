#!/usr/bin/env bash
# Builds the conformance runner as one standalone binary, which
# report.sh runs in place of `cargo test` when CONFORMANCE_RUNNER names it.
#
# Usage: conformance/runner/build-runner.sh <output file>
set -euo pipefail

OUT="$(realpath -m "${1:?usage: build-runner.sh <output file>}")"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

cd "$ROOT/implementations/rust/axum"
BIN="$(cargo test --test conformance --no-run --message-format=json-render-diagnostics |
    jq -r 'select(.reason == "compiler-artifact" and .target.name == "conformance") | .executable // empty')"
[ -x "$BIN" ] || {
    echo "cargo reported no conformance test binary" >&2
    exit 1
}
strip --strip-debug -o "$OUT" "$BIN"
