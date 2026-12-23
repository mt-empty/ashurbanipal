#!/usr/bin/env bash
# Runs one port's tests on the unreleased version of its framework or driver.
# Works on a copy, so tracked manifests and lockfiles never change.
set -euo pipefail

usage="usage: check-upcoming.sh axum|actix-web|sqlx|flask|express|spring|go"
target=${1:?$usage}
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

cd "$root"
git ls-files -z --cached --others --exclude-standard | tar --null --ignore-failed-read -T - -cf - | tar -xf - -C "$tmp"
cd "$tmp"
sh tools/sync-ports-frontend.sh

# Replaces `<crate> = { version = "…"` with the crate's main branch. A [patch]
# would be ignored, without failing, once main carries the next major version.
use_main() {
  local manifest=$1 crate=$2 repo=$3
  sed -i -E "s#^$crate = \{ version = \"[^\"]*\"#$crate = { git = \"https://github.com/$repo\", branch = \"main\"#" "$manifest"
  grep -q "^$crate = { git" "$manifest" || { echo "check-upcoming: no $crate version in $manifest" >&2; exit 1; }
}

show_crates() { grep -A2 -E "^name = \"($1)\"$" Cargo.lock; }

axum_tests() {
  cargo clippy -p ashurbanipal-axum --features sqlite,mysql -- -D warnings
  cargo test -p ashurbanipal-axum --features sqlite,mysql --lib
  # Every integration test except the conformance kit, which needs the demo host app.
  local tests=()
  for file in axum/tests/*.rs; do tests+=(--test "$(basename "$file" .rs)"); done
  cargo test -p ashurbanipal-axum --features sqlite,mysql "${tests[@]}"
}

actix_tests() {
  cargo clippy -p ashurbanipal-actix-web --features sqlite,mysql -- -D warnings
  cargo test -p ashurbanipal-actix-web --features sqlite,mysql --lib --test multi_source
}

case $target in
axum)
  cd implementations/rust
  use_main axum/Cargo.toml axum tokio-rs/axum
  cargo update
  show_crates axum
  axum_tests
  ;;
actix-web)
  cd implementations/rust
  use_main actix-web/Cargo.toml actix-web actix/actix-web
  # actix-web names its sibling crates by version, so a git dependency alone takes the released ones.
  printf '\n[patch.crates-io]\n' >>Cargo.toml
  for crate in actix-http actix-router actix-web-codegen; do
    echo "$crate = { git = \"https://github.com/actix/actix-web\", branch = \"main\" }" >>Cargo.toml
  done
  cargo update
  crates=$(show_crates 'actix-web|actix-http|actix-router|actix-web-codegen')
  echo "$crates"
  if grep -q 'source = "registry' <<<"$crates"; then
    echo "check-upcoming: a released actix crate is still in use" >&2
    exit 1
  fi
  actix_tests
  ;;
sqlx)
  cd implementations/rust
  use_main Cargo.toml sqlx launchbadge/sqlx
  cargo update
  show_crates sqlx
  cargo test -p ashurbanipal --features sqlite,mysql --lib
  axum_tests
  actix_tests
  ;;
flask)
  cd implementations/flask-python
  run=(uv run --isolated --extra dev
    --with "flask @ git+https://github.com/pallets/flask@main"
    --with "werkzeug @ git+https://github.com/pallets/werkzeug@main")
  "${run[@]}" python -c "from importlib.metadata import version; print(*(f'{p} {version(p)}' for p in ['flask', 'werkzeug']), sep='\n')"
  "${run[@]}" pytest -q
  ;;
express)
  cd implementations/node-express
  # The default branch: numbered release branches lag behind it.
  pnpm add github:expressjs/express
  # The prebuilt sqlite3 needs a newer glibc than the devcontainer has. A source build needs Node's
  # headers already cached, because node-gyp cannot unpack them with the tar this package forces.
  node -e 'require("sqlite3")' 2>/dev/null || npm_config_build_from_source=true pnpm rebuild sqlite3
  echo "express $(node -p 'require("express/package.json").version')"
  pnpm run typecheck
  pnpm run build
  pnpm test
  ;;
spring)
  cd implementations/spring-boot-starter
  repo=https://repo.spring.io/snapshot
  boot=$(curl -fsSL --retry 3 "$repo/org/springframework/boot/spring-boot/maven-metadata.xml" |
    grep -oE '<version>[0-9.]+-SNAPSHOT' | sed 's/<version>//' | sort -V | tail -n 1)
  echo "Spring Boot ${boot:?no snapshot version found}"
  cat >"$tmp/snapshots.init.gradle.kts" <<EOF
allprojects {
    repositories {
        maven {
            url = uri("$repo")
            mavenContent { snapshotsOnly() }
        }
    }
}
EOF
  ./gradlew -I "$tmp/snapshots.init.gradle.kts" test "-PspringBootVersion=$boot"
  ;;
go)
  cd implementations/go-nethttp
  GOTOOLCHAIN=$(curl -fsSL --retry 3 'https://go.dev/dl/?mode=json&include=all' | jq -er '.[0].version')
  export GOTOOLCHAIN
  go version
  go vet -tags sqlite,mysql ./...
  go test -race -tags sqlite,mysql ./...
  ;;
*)
  echo "$usage" >&2
  exit 2
  ;;
esac
