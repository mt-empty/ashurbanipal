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

# dependency:list lines become group:artifact:type:version.
maven() {
  local out="$PWD/build/$1"
  shift
  mvn -q -B -f consumer-check/maven/pom.xml -Dmaven.repo.local="$PWD/build/m2" dependency:list \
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
