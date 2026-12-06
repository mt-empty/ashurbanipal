#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
generated=$(mktemp)
trap 'rm -f "$generated"' EXIT

check() {
    (cd "$root/tools/seed-gen" && cargo run --quiet -- "$1") >"$generated"
    shift
    for committed in "$@"; do
        cmp -s "$generated" "$root/$committed" || {
            printf '%s\n' "$committed is out of date; run: mise run conformance:seed-gen" >&2
            exit 1
        }
    done
}

check postgres .devcontainer/db/init/01-seed.sql conformance/seed/seed.sql
check mysql conformance/seed/seed.mysql.sql
check sqlite conformance/seed/seed.sqlite.sql
