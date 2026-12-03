#!/bin/sh
# Runs the go-nethttp tests with every dependency at its newest release; go.mod holds the minimums hosts must meet.
set -eu
cd "$(dirname "$0")/../implementations/go-nethttp"
tmp=$(mktemp -d)
cp go.mod go.sum "$tmp/"
trap 'cp "$tmp/go.mod" "$tmp/go.sum" . && rm -rf "$tmp"' EXIT
go get -u -t -tags sqlite,mysql ./...
go list -m -f '{{if not .Indirect}}{{.Path}} {{.Version}}{{end}}' all | tail -n +2
go vet -tags sqlite,mysql ./...
go test -race -tags sqlite,mysql ./...
