#!/usr/bin/env bash
# Starts (up) or removes (down) this worktree's own Postgres, MySQL and MariaDB, loaded with its
# seed. mise.toml reads the addresses that `up` writes to .env.databases.local.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
env_file="$root/.env.databases.local"
prefix=ashb-db-
name=$prefix$(basename "$root" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9\n' '-')

compose() {
    docker compose --progress quiet --project-name "$name" \
        -f "$root/.devcontainer/docker-compose.yml" -f "$root/.devcontainer/docker-compose.private.yml" "$@"
}

remove_own() {
    rm -f "$env_file"
    compose down --volumes
}

# Sets left behind by deleted worktrees. Compose labels each container with the folder it came from.
remove_orphans() {
    docker ps --all --filter "name=^$prefix" \
        --format '{{.Label "com.docker.compose.project"}} {{.Label "com.docker.compose.project.working_dir"}}' |
        sort -u | while read -r project dir; do
        [[ $project == "$prefix"* && -n $dir && ! -d $dir ]] || continue
        echo "removing $project: $dir no longer exists"
        docker compose --progress quiet --project-name "$project" down --volumes </dev/null
    done
}

# seed_version <service> <client command...>
seed_version() {
    local service=$1
    shift
    compose exec -T -e MYSQL_PWD=ashurbanipal "$service" "$@" 'select seed_version from _conformance_meta'
}

case "${1:-}" in
up)
    expected=$(<"$root/conformance/seed/VERSION")
    remove_orphans
    remove_own
    compose up --detach --wait --wait-timeout 90 --quiet-pull db mysql mariadb || {
        compose logs --tail 15 >&2
        remove_own
        exit 1
    }
    loaded="$(seed_version db psql -U ashurbanipal -Atc) $(seed_version mysql mysql -uroot -Dashurbanipal -BNe) $(
        seed_version mariadb mariadb -uroot -Dashurbanipal -BNe)"
    [[ $loaded == "$expected $expected $expected" ]] || {
        echo "loaded seed versions are $loaded, expected $expected; run: mise run conformance:seed-gen" >&2
        remove_own
        exit 1
    }
    cat >"$env_file" <<ENV
DATABASE_URL=postgres://ashurbanipal:ashurbanipal@$(compose port db 5432)/ashurbanipal
MYSQL_TEST_URL=mysql://root:ashurbanipal@$(compose port mysql 3306)/ashurbanipal
MARIADB_TEST_URL=mysql://root:ashurbanipal@$(compose port mariadb 3306)/ashurbanipal
ENV
    echo "ready, seed version $expected; mise tasks here use:"
    cat "$env_file"
    ;;
down)
    remove_own
    echo "removed; mise tasks here use the shared databases"
    ;;
*)
    echo "usage: $0 up|down" >&2
    exit 2
    ;;
esac
