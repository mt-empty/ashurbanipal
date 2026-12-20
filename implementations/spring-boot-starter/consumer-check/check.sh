#!/usr/bin/env bash
# Publishes the starter to build/repo and checks what a host app resolves from it.
# Needs jq and, under CI, mvn.
set -euo pipefail
cd "$(dirname "$0")/.."

fail() { echo "consumer-check: $*" >&2; exit 1; }

./gradlew -q publishMavenPublicationToPlaceholderRepository
version=$(sed -n 's/^version = "\(.*\)"/\1/p' build.gradle.kts)
module=build/publications/maven/module.json

jq -e '[.variants[].dependencies[]? | select(.attributes."org.gradle.category" == "platform")] == []' \
  "$module" >/dev/null || fail "published metadata declares a platform"
jq -e '[.variants[].attributes."org.gradle.jvm.version" | select(. != null)] | unique == [17]' \
  "$module" >/dev/null || fail "published JVM minimum is not 17"
jq -e '[.variants[].dependencies[]? | select(.module == "kotlin-stdlib") | .version.requires] | unique == ["2.2.21"]' \
  "$module" >/dev/null || fail "published kotlin-stdlib minimum is not 2.2.21"

# Every module the host already had must keep its version once the starter is added.
unchanged() {
  local changed
  changed=$(comm -23 <(sort "$1") <(sort "$2"))
  [ -z "$changed" ] || fail "$3 host versions changed by the starter:"$'\n'"$changed"
}

host() { ./gradlew -q -p consumer-check versions "$@"; }

host -Pboot=4.0.9 >build/host-without.txt
host -Pboot=4.0.9 -Pstarter="$version" >build/host-with.txt
grep -q ':ashurbanipal-spring-boot-starter ' build/host-with.txt || fail "Gradle host did not resolve the starter"
unchanged build/host-without.txt build/host-with.txt Gradle

# A host with no BOM gets every version from the starter's own metadata.
host -Pstarter="$version" >/dev/null

# Waits and retries when Maven Central rate-limits; any other failure is final.
# -U: Maven may otherwise remember the failed download.
mvn_retrying() {
  local delay log=build/mvn.log
  for delay in 30 60 120 0; do
    mvn -U "$@" 2>&1 | tee "$log" && return 0
    grep -q 'status code: 429' "$log" && [ "$delay" -gt 0 ] || return 1
    echo "consumer-check: Maven Central answered 429, retrying in ${delay}s" >&2
    sleep "$delay"
  done
}

# dependency:list lines become group:artifact:type:version.
maven() {
  local out="$PWD/build/$1"
  shift
  mvn_retrying -q -B -f consumer-check/maven/pom.xml -Dmaven.repo.local="$PWD/build/m2" dependency:list \
    -DoutputFile="$out" "$@"
  sed -i -n 's/^ *\([^ :]*:[^ :]*:[^ :]*:[^ :]*\):[a-z]*.*$/\1/p' "$out"
}

if command -v mvn >/dev/null; then
  # A cached copy of this version would hide the one just published.
  rm -rf build/m2/io/github/mt-empty
  maven maven-without.txt
  maven maven-with.txt -Pstarter -Dstarter.version="$version"
  grep -q ':ashurbanipal-spring-boot-starter:' build/maven-with.txt || fail "Maven host did not resolve the starter"
  unchanged build/maven-without.txt build/maven-with.txt Maven
elif [ -n "${CI:-}" ]; then
  fail "mvn not found"
else
  echo "consumer-check: mvn not found, Maven host skipped" >&2
fi
echo "consumer-check: ok"
