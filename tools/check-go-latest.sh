#!/bin/sh
# Runs the go-nethttp tests with every dependency at its newest release; go.mod holds the minimums hosts must meet.
# Works on a copy through -modfile, so the tracked go.mod and go.sum never change.
set -eu
cd "$(dirname "$0")/../implementations/go-nethttp"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp go.mod go.sum "$tmp/"
export GOFLAGS="-modfile=$tmp/go.mod"
go get -u -t -tags sqlite,mysql ./...
# modernc.org/sqlite supports only the exact libc version its own go.mod names.
sqlite=$(go list -m -f '{{.Version}}' modernc.org/sqlite)
libc=$(go mod graph | awk -v from="modernc.org/sqlite@$sqlite" '$1 == from && $2 ~ /^modernc.org\/libc@/ { sub(/.*@/, "", $2); print $2 }')
go get "modernc.org/libc@$libc"
go list -m -f '{{if not .Indirect}}{{.Path}} {{.Version}}{{end}}' all | tail -n +2
go vet -tags sqlite,mysql ./...
go test -race -tags sqlite,mysql ./...
