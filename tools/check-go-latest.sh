#!/bin/sh
# Runs the go-nethttp tests with every direct dependency at its newest release; go.mod holds the minimums hosts must meet.
# Works on a copy through -modfile, so the tracked go.mod and go.sum never change.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root/implementations/go-nethttp"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp go.mod go.sum "$tmp/"
export GOFLAGS="-modfile=$tmp/go.mod"
go get -t $(go list -m -f '{{if not (or .Main .Indirect)}}{{.Path}}@latest{{end}}' all)
go list -m -f '{{if not (or .Main .Indirect)}}{{.Path}} {{.Version}}{{end}}' all | grep .
go vet -tags sqlite,mysql ./...
go test -race -tags sqlite,mysql ./...
