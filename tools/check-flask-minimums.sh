#!/bin/sh
# Runs the Flask tests with each runtime dependency at the minimum pyproject.toml declares.
set -eu
cd "$(dirname "$0")/../implementations/flask-python"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export UV_PROJECT_ENVIRONMENT="$tmp/venv"
uv sync -q --extra dev
# Exact pins read from pyproject.toml, so a minimum that can't be installed fails.
"$tmp/venv/bin/python" - >"$tmp/minimums.txt" <<'PY'
import re
import tomllib

with open("pyproject.toml", "rb") as f:
    project = tomllib.load(f)["project"]
extras = project["optional-dependencies"]
for requirement in project["dependencies"] + extras["postgres"] + extras["mysql"]:
    match = re.fullmatch(r"([A-Za-z0-9_.-]+(?:\[[a-z]+\])?)>=([0-9.]+)", requirement)
    if not match:
        raise SystemExit(f"expected name>=version, got {requirement}")
    print(f"{match[1]}=={match[2]}")
PY
cat "$tmp/minimums.txt"
# PyMySQL before 1.2 needs cryptography for MySQL's default sign-in without TLS.
uv pip install -q --python "$tmp/venv/bin/python" -r "$tmp/minimums.txt" cryptography
uv pip list --python "$tmp/venv/bin/python" | grep -iE '^(flask|werkzeug|jinja2|psycopg|psycopg-binary|pymysql|cryptography) '
"$tmp/venv/bin/python" -m pytest -q
