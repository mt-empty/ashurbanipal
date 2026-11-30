#!/bin/sh
# Builds and tests node-express with each runtime and peer dependency at the minimum package.json declares.
set -eu
cd "$(dirname "$0")/../implementations/node-express"
tmp=$(mktemp -d)
cp package.json pnpm-lock.yaml "$tmp/"
restore() {
    cp "$tmp/package.json" "$tmp/pnpm-lock.yaml" .
    rm -rf "$tmp"
    pnpm install --frozen-lockfile --silent
}
trap restore EXIT
node -e '
const fs = require("fs");
const pkg = JSON.parse(fs.readFileSync("package.json"));
for (const [name, range] of Object.entries({ ...pkg.dependencies, ...pkg.peerDependencies })) {
  const version = /^\^(\d+\.\d+\.\d+)$/.exec(range)?.[1];
  if (!version) throw new Error(`${name}: expected ^x.y.z, got ${range}`);
  const section = name in pkg.dependencies ? pkg.dependencies : pkg.devDependencies;
  section[name] = version;
  console.log(`${name}@${version}`);
}
fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2));
'
pnpm install --no-frozen-lockfile --silent
pnpm list --depth 0
pnpm run typecheck
pnpm run build
pnpm test
