#!/bin/bash
# Makes the readme's showcase video, showcase.mp4 here: seeds the showcase databases, captures stills
# of the real viewer on them, and renders those. The story and its captions are in script.js.
# RENDER_ONLY=1 keeps the stills, for a change to script.js or stage.js.
#
# readme.md links the upload as a bare URL: in a <video> tag, GitHub's media-src policy blocks it for
# signed-in visitors.

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

if ! command -v "${FFMPEG:-ffmpeg}" >/dev/null 2>&1; then
    echo "[FAIL] ffmpeg is not installed; install it or set FFMPEG to its path." >&2
    exit 1
fi

# font <file> <sha256> <path in github.com/google/fonts at the pinned commit>
font() {
    if ! echo "$2  .fonts/$1" | sha256sum --check --status 2>/dev/null; then
        mkdir -p .fonts
        curl -sSfL "https://raw.githubusercontent.com/google/fonts/$3" -o ".fonts/$1"
        echo "$2  .fonts/$1" | sha256sum --check --quiet
    fi
}
font Inter.ttf 29160a80ff49ddcab2c97711247e08b1fab27a484a329ce8b813d820dc559031 \
    dbfdcd6cf817c18d0ea706577a40d9c490f2d821/ofl/inter/Inter%5Bopsz,wght%5D.ttf
font JetBrainsMono.ttf 48715a42ec242c21e9f02692891e147d022299a52e48d5e413e1a942193ffeda \
    5b2a790a0441798066e4271b1052c4aa2237eeee/ofl/jetbrainsmono/JetBrainsMono%5Bwght%5D.ttf

if [ -z "${RENDER_ONLY:-}" ]; then
    : "${DATABASE_URL:?must be set; the showcase databases are made on its server}"
    seed() {
        psql "$DATABASE_URL" -q -c "drop database if exists $1 with (force)" -c "create database $1"
        psql "${DATABASE_URL%/*}/$1" -q -v ON_ERROR_STOP=1 -f "$2"
    }
    seed showcase_orders seed.sql
    seed showcase_inventory seed-inventory.sql

    node_port=../../../implementations/node-express
    (cd "$node_port" && npm run -s sync-frontend)
    "$node_port/node_modules/.bin/tsx" host.ts &
    host=$!
    trap 'kill "$host" 2>/dev/null || true' EXIT
    until curl -sf -o /dev/null http://localhost:4337/health; do
        kill -0 "$host" # Ends the script if the host did.
        sleep 0.2
    done
    node capture.mts
fi

node render.mts showcase.mp4
size=$(stat -c %s showcase.mp4)
echo "[OK] $PWD/showcase.mp4, $((size / 1000)) kB"
if [ "$size" -gt 10000000 ]; then
    echo "[WARN] Over the 10 MB GitHub takes on a free plan; raise CRF in render.mts." >&2
fi
echo "Post it in a comment on GitHub, then put the URL it gets on a line of its own in readme.md."
