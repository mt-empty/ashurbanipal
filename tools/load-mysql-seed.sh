#!/usr/bin/env bash
# Loads the MySQL conformance seed into the MYSQL_TEST_URL and MARIADB_TEST_URL
# databases, then checks the version each server reports.
set -euo pipefail

seed_dir="$(dirname "$0")/../conformance/seed"
expected=$(<"$seed_dir/VERSION")

for name in MYSQL_TEST_URL MARIADB_TEST_URL; do
    if [[ ! ${!name:-} =~ ^mysql://([^:@/]+):([^@/]*)@([^:@/]+):([0-9]+)/([^/?]+)$ ]]; then
        echo "$name must be set to mysql://user:password@host:port/database" >&2
        exit 1
    fi
    export MYSQL_PWD="${BASH_REMATCH[2]}"
    client=(mysql --user="${BASH_REMATCH[1]}" --host="${BASH_REMATCH[3]}" --port="${BASH_REMATCH[4]}" "${BASH_REMATCH[5]}")

    echo "$name: loading"
    "${client[@]}" <"$seed_dir/seed.mysql.sql" >/dev/null
    loaded=$("${client[@]}" --batch --skip-column-names --execute='select seed_version from _conformance_meta')
    if [[ $loaded != "$expected" ]]; then
        echo "$name: seed version is $loaded, expected $expected; run: mise run conformance:seed-gen" >&2
        exit 1
    fi
    echo "$name: seed version $loaded"
done
