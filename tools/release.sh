#!/usr/bin/env bash
# Runs the scripted steps of a feature release (X.Y.0) of every port.
# docs/publishing-checklist.md, "Cutting a release", owns the procedure.
#
#   release.sh prepare X.Y.0               # set versions, lock files, changelogs and the ledger; commits nothing
#   release.sh tag X.Y.0 [commit]          # print which tags would be pushed
#   release.sh tag X.Y.0 [commit] --push   # sign and push them in order; safe to run again after a stop
#   release.sh watch X.Y.0                 # print each port's state when it changes, until all are live or one fails
set -euo pipefail

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"
ledger=docs/publishing-checklist.md

# In tag order: the adapters need the core on crates.io first.
# directory under implementations/ | package | tag prefix | publish workflow | page that exists once {v} is public
ports=(
    "rust/core|ashurbanipal|ashurbanipal-v|rust-core-publish.yml|https://crates.io/api/v1/crates/ashurbanipal/{v}"
    "node-express|ashurbanipal-node-express|ashurbanipal-node-express-v|node-express-publish.yml|https://registry.npmjs.org/ashurbanipal-node-express/{v}"
    "flask-python|ashurbanipal-flask|ashurbanipal-flask-v|flask-python-publish.yml|https://pypi.org/pypi/ashurbanipal-flask/{v}/json"
    "spring-boot-starter|ashurbanipal-spring-boot-starter|ashurbanipal-spring-boot-starter-v|spring-boot-starter-publish.yml|https://repo1.maven.org/maven2/io/github/mt-empty/ashurbanipal-spring-boot-starter/{v}/ashurbanipal-spring-boot-starter-{v}.pom"
    "go-nethttp|ashurbanipal-go-nethttp|implementations/go-nethttp/v|go-nethttp-publish.yml|"
    "rust/axum|ashurbanipal-axum|ashurbanipal-axum-v|rust-axum-publish.yml|https://crates.io/api/v1/crates/ashurbanipal-axum/{v}"
    "rust/actix-web|ashurbanipal-actix-web|ashurbanipal-actix-web-v|rust-actix-web-publish.yml|https://crates.io/api/v1/crates/ashurbanipal-actix-web/{v}"
)

die() {
    printf 'release: %s\n' "$*" >&2
    exit 1
}

# Sets dir, package, prefix, tag, workflow and page for one entry of `ports`.
read_port() {
    IFS='|' read -r dir package prefix workflow page <<<"$1"
    tag=$prefix$version
    page=${page//\{v\}/$version}
}

# Replaces text in a file: replace <file> <count> <old> <new>. Fails, leaving
# the file alone, unless <old> occurs exactly <count> times.
replace() {
    perl -e '
        my ($file, $count, $old, $new) = @ARGV;
        local $/;
        open my $in, "<", $file or die "release: $file: $!\n";
        my $text = <$in>;
        my $found = $text =~ s/\Q$old\E/$new/g || 0;
        $found == $count or die "release: $file: expected $count of \"$old\", found $found\n";
        open my $out, ">", $file or die "release: $file: $!\n";
        print $out $text;
        close $out or die "release: $file: $!\n";
    ' "$@"
}

# Prints the `with:` settings of a workflow's schema-conformance job, without comments.
schema_settings() {
    awk '
        /uses: .*_conformance-schema\.yml/ { job = 1; next }
        job && /^    with:/ { on = 1; next }
        on && /^ *(#.*)?$/ { next }
        on && !/^      / { exit }
        on
    ' ".github/workflows/$1"
}

check_schema_settings() {
    local entry conformance settings
    for entry in "${ports[@]}"; do
        read_port "$entry"
        [ "$dir" != rust/core ] || continue
        case $dir in
            rust/*) conformance=rust-${dir#rust/}-conformance.yml ;;
            spring-boot-starter) conformance=spring-boot-conformance.yml ;;
            *) conformance=${dir%%-*}-conformance.yml ;;
        esac
        settings=$(schema_settings "$workflow")
        [ -n "$settings" ] || die "$workflow: no schema-conformance settings found"
        [ "$settings" = "$(schema_settings "$conformance")" ] ||
            die "$workflow and $conformance run the schema check with different settings"
    done
}

# Prints the version at the top of a port's changelog. Ports differ here after a patch release.
released_version() {
    sed -n 's/^## \[\([0-9.]*\)\].*/\1/p' "implementations/$1/CHANGELOG.md" | sed -n 1p
}

# Lists commits whose user-facing changes git-cliff can miss: it reads only the
# subject of a squashed commit, and skips build, chore and ci commits.
list_possible_gaps() {
    local commit subject lines files
    for commit in $(git rev-list --reverse "$1..HEAD"); do
        subject=$(git log -1 --format=%s "$commit")
        lines=$(git log -1 --format=%b "$commit" |
            grep -E '^\s*(\* )?(feat|fix|perf|security|refactor|build|revert)(\([^)]*\))?!?:|BREAKING|RUSTSEC|GHSA|CVE-|GO-20|[Ss]ecurity' || true)
        files=
        if [[ ! $subject =~ ^(feat|fix|perf|security|refactor|docs?|revert)[\(!:] && $subject != "chore(release)"* ]]; then
            files=$(git diff-tree --no-commit-id --name-only -r "$commit" -- \
                ':(glob)implementations/**/Cargo.*' ':(glob)implementations/**/pyproject.toml' ':(glob)implementations/**/uv.lock' \
                ':(glob)implementations/**/package.json' ':(glob)implementations/**/pnpm-lock.yaml' ':(glob)implementations/**/go.*' \
                ':(glob)implementations/**/*.gradle.kts' ':(glob)implementations/**/gradle/**')
        fi
        [ -n "$lines$files" ] || continue
        printf '== %s %s\n' "${commit:0:8}" "$subject"
        [ -z "$lines" ] || printf '%s\n' "$lines"
        [ -z "$files" ] || printf 'dependencies: %s\n' "${files//$'\n'/, }"
    done
}

prepare() {
    local prev core_prev entry section manifest lock i=implementations
    local -a old_versions=()
    [ -z "$(git status --porcelain)" ] || die "the working tree has uncommitted changes (to undo a failed prepare: git restore .)"
    git fetch -q --tags origin main
    git merge-base --is-ancestor origin/main HEAD || die "this branch is behind origin/main"

    for entry in "${ports[@]}"; do
        read_port "$entry"
        prev=$(released_version "$dir")
        [ "$prev" != "$version" ] && [ "$(printf '%s\n' "$prev" "$version" | sort -V | tail -1)" = "$version" ] ||
            die "$package: $version is not newer than $prev"
        git rev-parse -q --verify "refs/tags/$prefix$prev" >/dev/null ||
            die "$package $prev has no tag, so its changelog would start too early"
        old_versions+=(-e "$prev")
    done
    tools/check-changelogs.sh
    check_schema_settings
    core_prev=$(released_version rust/core)

    for entry in "${ports[@]}"; do
        read_port "$entry"
        prev=$(released_version "$dir")
        section=$(mise run -q "changelog:${dir//\//-}" 2>"$log") || { cat "$log" >&2; die "changelog:${dir//\//-} failed"; }
        [[ $section == *$'\n- '* ]] || printf 'release: %s has no changelog entries\n' "$package" >&2
        section=${section/"## [Unreleased]"/"## [$version] - $(date -u +%F)"}
        replace "$i/$dir/CHANGELOG.md" 1 "## [$prev]" "$section"$'\n\n'"## [$prev]"
        replace "$ledger" 1 "| $prev | \`$prefix*\`" "| $version | \`$prefix*\`"

        # Lock files are edited in place: `uv lock` rewrites the whole file in its own format revision.
        manifest='' lock=''
        case $dir in
            rust/*) manifest=$dir/Cargo.toml lock=rust/Cargo.lock ;;
            flask-python) manifest=$dir/pyproject.toml lock=$dir/uv.lock ;;
            spring-boot-starter) manifest=$dir/build.gradle.kts ;;
            node-express) replace "$i/$dir/package.json" 1 "\"version\": \"$prev\"" "\"version\": \"$version\"" ;;
        esac
        [ -z "$manifest" ] || replace "$i/$manifest" 1 $'\nversion = "'"$prev\"" $'\nversion = "'"$version\""
        [ -z "$lock" ] || replace "$i/$lock" 1 "name = \"$package\""$'\nversion = "'"$prev\"" "name = \"$package\""$'\nversion = "'"$version\""
        case $dir in
            rust/axum | rust/actix-web)
                replace "$i/$dir/Cargo.toml" 1 "ashurbanipal = { version = \"${core_prev%.*}\"" "ashurbanipal = { version = \"${version%.*}\""
                ;;
        esac
    done
    # Exits 1 even when it fixed everything, because the ledger is ahead of the tags.
    tools/check-doc-versions.sh --fix 2>/dev/null || true
    tools/check-changelogs.sh

    printf '\n%s\n' "Changes the generated notes may miss or file wrongly (squash bodies, dependencies, security, breaking):"
    list_possible_gaps "ashurbanipal-v${core_prev%.*}.0"
    printf '\n%s\n' "Lines that still name the previous version (none is expected to need a change):"
    git grep -nF "${old_versions[@]}" -- '*.md' '*.toml' '*.json' '*.kts' ':!*CHANGELOG.md' || true
    printf '\n%s\n' "Prepared $version, uncommitted. The core's previous release was $core_prev."
}

# Prints "<status> <conclusion> <commit> <url>" for a tag's latest publish run, or nothing if it has none.
publish_run() {
    gh run list --workflow "$workflow" --branch "$tag" --limit 1 --json status,conclusion,headSha,url \
        --jq '.[] | "\(.status) \(.conclusion | if . == "" then "-" else . end) \(.headSha) \(.url)"'
}

# Waits for a publish run other than <before> and prints its link.
wait_for_run() {
    local before=$1 run try
    for ((try = 0; try < 24; try++)); do
        run=$(publish_run 2>"$log") || run=
        if [ -n "$run" ] && [ "${run##* }" != "${before##* }" ]; then
            echo "${run##* }"
            return
        fi
        sleep 5
    done
    die "$tag is pushed, but no new $workflow run appeared in two minutes. $(tail -1 "$log")"
}

# Call once per polling round with that round's GitHub error, or "" if there was none.
misses=0
count_misses() {
    if [ -z "$1" ]; then
        misses=0
        return
    fi
    misses=$((misses + 1))
    [ "$misses" -lt 10 ] || die "GitHub gave no answer $misses times in a row: $1"
}

on_registry() {
    [ -z "$page" ] || curl -sf -m 20 -A release-check -o /dev/null "$page"
}

wait_for_core() {
    local run error
    read_port "${ports[0]}"
    on_registry && return
    echo "waiting for $package $version on crates.io before tagging the adapters"
    until on_registry; do
        error=
        run=$(publish_run 2>"$log") || { run='' error="gh failed. $(tail -1 "$log")"; }
        count_misses "$error"
        case $run in
            "completed success "*) ;;
            completed*) die "the $package publish run failed: ${run##* }" ;;
        esac
        sleep 30
    done
    # cargo reads the sparse index, which can lag behind the API.
    sleep 30
}

push_tags() {
    local push=$1 commit=$2 commits release entry remote notes before link
    git fetch -q --tags origin main
    commits=$(git log origin/main -300 --format='%H %s')
    release=$(grep -m1 -F " chore(release): $version across all seven ports" <<<"$commits" | cut -d' ' -f1) ||
        die "origin/main has no release commit for $version"
    commit=$(git rev-parse -q --verify "${commit:-$release}^{commit}") || die "$commit is not a commit"
    git merge-base --is-ancestor "$release" "$commit" && git merge-base --is-ancestor "$commit" origin/main ||
        die "$commit is not the release commit ${release:0:8} or a later commit on origin/main"

    for entry in "${ports[@]}"; do
        read_port "$entry"
        notes=$(git show "$commit:implementations/$dir/CHANGELOG.md")
        [[ $notes == *"## [$version] - "* ]] || die "$dir/CHANGELOG.md has no $version section in $commit"
    done

    for entry in "${ports[@]}"; do
        read_port "$entry"
        remote=$(git ls-remote --tags origin "refs/tags/$tag^{}" | cut -f1)
        if [ -n "$remote" ]; then
            # After a failed publish, a tag can be on a later fix commit.
            git merge-base --is-ancestor "$release" "$remote" && git merge-base --is-ancestor "$remote" origin/main ||
                die "$tag is already pushed, but on $remote, which is not on main since the release commit"
            link=$(wait_for_run "")
            echo "$tag: already pushed on ${remote:0:8}, $link"
            continue
        fi
        # A run without a tag means the tag was deleted after a failed publish.
        before=$(publish_run)
        if [[ $before == *" $commit "* ]]; then
            die "$tag was already pushed on ${commit:0:8} and then deleted. Name the fix commit: release:tag $version <commit>"
        fi
        if git rev-parse -q --verify "refs/tags/$tag" >/dev/null && [ "$(git rev-parse "$tag^{commit}")" != "$commit" ]; then
            die "the local tag $tag is not on ${commit:0:8}. If it is left from a failed publish: git tag -d $tag"
        fi
        if [ "$push" = 0 ]; then
            echo "$tag: would tag ${commit:0:8}"
            continue
        fi
        case $dir in
            rust/axum | rust/actix-web)
                wait_for_core
                read_port "$entry"
                ;;
        esac
        git rev-parse -q --verify "refs/tags/$tag" >/dev/null || git tag -s "$tag" -m "$package $version" "$commit"
        # One tag per push: GitHub starts no workflow when more than three arrive together.
        git push -q origin "refs/tags/$tag"
        link=$(wait_for_run "$before")
        echo "$tag: pushed on ${commit:0:8}, $link"
    done
}

# Prints one port's state in words; fails if GitHub can't be reached.
port_state() {
    local run release
    run=$(publish_run) || return 1
    case $run in
        "") echo "no publish run yet" ;;
        "completed success "*)
            if ! on_registry; then
                echo "published, not on the registry yet"
            elif release=$(gh release view "$tag" --json tagName 2>&1); then
                echo "live"
            elif [[ $release == *"release not found"* ]]; then
                echo "FAILED: published, but its GitHub Release is missing"
            else
                echo "$release" >&2
                return 1
            fi
            ;;
        completed*) echo "FAILED: ${run##* }" ;;
        waiting*) echo "waiting for your approval: ${run##* }" ;;
        *) echo "publish run in progress" ;;
    esac
}

watch_ports() {
    local entry state live failed active error
    declare -A last=()
    while :; do
        live=0 failed=0 active=0 error=
        for entry in "${ports[@]}"; do
            read_port "$entry"
            if [ "${last[$tag]:-}" != live ]; then
                state=$(port_state 2>"$log") || {
                    error="gh failed. $(tail -1 "$log")"
                    state=${last[$tag]:-"no answer from GitHub yet"}
                }
                [ "$state" = "${last[$tag]:-}" ] || echo "$package $version: $state"
                last[$tag]=$state
            fi
            case ${last[$tag]} in
                live) live=$((live + 1)) ;;
                FAILED*) failed=$((failed + 1)) ;;
                "no publish run yet") ;;
                *) active=$((active + 1)) ;;
            esac
        done
        if [ "$live" = ${#ports[@]} ]; then
            echo "all ${#ports[@]} ports are live at $version"
            return
        fi
        count_misses "$error"
        [ "$failed" = 0 ] || [ "$active" != 0 ] || die "$failed failed, $live live, and nothing is still running"
        sleep 30
    done
}

usage="usage: release.sh prepare X.Y.0 | tag X.Y.0 [commit] [--push] | watch X.Y.0"
command=${1:-}
version=${2:-}
[[ $version =~ ^[0-9]+\.[0-9]+\.0$ ]] || die "$usage"
shift 2
log=$(mktemp)
trap 'rm -f "$log"' EXIT
case $command:$# in
    prepare:0) prepare ;;
    watch:0) watch_ports ;;
    tag:0) push_tags 0 "" ;;
    tag:1) if [ "$1" = --push ]; then push_tags 1 ""; else push_tags 0 "$1"; fi ;;
    tag:2) [ "$2" = --push ] || die "$usage"; push_tags 1 "$1" ;;
    *) die "$usage" ;;
esac
