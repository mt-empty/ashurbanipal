#!/usr/bin/env python3
"""Database round trips and request time per API call, for every port (tools/db-perf/README.md)."""

from __future__ import annotations

import argparse
import contextlib
import datetime
import hashlib
import http.client
import json
import os
import platform
import random
import signal
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from pathlib import Path

TOOL = Path(__file__).resolve().parent
TOOL_REPO = TOOL.parents[1]
SCRATCH_DB = "ashurbanipal_dbperf"
CONTROL_PORT = 6449
HTTP_BASE, PROXY_BASE = 4750, 6450
ALL_PORTS = ["rust", "go", "node", "flask", "spring"]
PREFIX = "/__ashurbanipal/api"

FILTER = json.dumps([{"column": "status", "op": "=", "value": "shipped"}])
ON = [{"left": {"join": 0, "column": "user_id"}, "op": "=", "right": "id"}]
JOIN = json.dumps(
    {
        "table": "perf_events",
        "joins": [
            {"type": "inner", "table": "users", "on": ON}
        ],
    }
)


def q(**params) -> str:
    return urllib.parse.urlencode(params)


CALLS = [
    ("sources", "/sources"),
    ("tables", "/tables"),
    ("structure", "/tables/structure?" + q(table="perf_events")),
    ("page", "/tables/data?" + q(table="perf_events", limit=100)),
    ("sort date, indexed", "/tables/data?" + q(table="perf_events", limit=100, sort="occurred_at", order="desc")),
    ("sort date, no index", "/tables/data?" + q(table="perf_events", limit=100, sort="shipped_on", order="desc")),
    (
        "filter + sort",
        "/tables/data?" + q(table="perf_events", limit=100, sort="occurred_at", order="desc", filter=FILTER),
    ),
    ("count", "/tables/count?" + q(table="perf_events")),
    ("value counts", "/tables/value-counts?" + q(table="perf_events", column="status")),
    ("join", "/tables/join?" + q(join=JOIN, limit=100)),
]

# Settings a developer's shell may carry that would change what a demo serves.
DEMO_ENV_DROP = ("SIBLING_PORT", "SIBLING_LABEL", "INSTANCE_LABEL", "MARIADB_TEST_URL", "SPRING_PROFILES_ACTIVE")


def say(message: str) -> None:
    print(f"[db-perf] {message}", flush=True)


def run(cmd: list[str], **kwargs) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, check=True, **kwargs)


# ---------------------------------------------------------------- databases


class Postgres:
    name = "postgres"
    protocol = "pg"

    def __init__(self) -> None:
        self.url = os.environ["DATABASE_URL"]
        p = urllib.parse.urlparse(self.url)
        self.host, self.port = p.hostname, p.port or 5432
        self.user, self.password = urllib.parse.unquote(p.username or ""), urllib.parse.unquote(p.password or "")
        self.scratch_url = urllib.parse.urlunparse(p._replace(path="/" + SCRATCH_DB))

    def psql(self, url: str, *args: str, **kwargs) -> str:
        out = run(["psql", "-XAtq", "-v", "ON_ERROR_STOP=1", url, *args], capture_output=True, text=True, **kwargs)
        return out.stdout

    def setup(self, checkout: Path) -> None:
        self.psql(self.url, "-c", f"drop database if exists {SCRATCH_DB}")
        self.psql(self.url, "-c", f"create database {SCRATCH_DB}")
        self.psql(self.scratch_url, "-f", str(checkout / "conformance/seed/seed.sql"))
        self.psql(self.scratch_url, "-f", str(TOOL / "perf_events.postgres.sql"))

    def teardown(self) -> None:
        self.psql(self.url, "-c", f"drop database if exists {SCRATCH_DB}")

    def version(self) -> str:
        return self.psql(self.url, "-c", "show server_version").strip()

    def proxied(self, proxy_port: int) -> dict[str, str]:
        user, password = urllib.parse.quote(self.user, safe=""), urllib.parse.quote(self.password, safe="")
        return {
            "url": f"postgres://{user}:{password}@127.0.0.1:{proxy_port}/{SCRATCH_DB}?sslmode=disable",
            "jdbc": f"jdbc:postgresql://127.0.0.1:{proxy_port}/{SCRATCH_DB}?sslmode=disable",
        }


class MySql:
    name = "mysql"
    protocol = "mysql"

    def __init__(self, work: Path) -> None:
        p = urllib.parse.urlparse(os.environ["MYSQL_TEST_URL"])
        self.host, self.port = p.hostname, p.port or 3306
        self.user, self.password = urllib.parse.unquote(p.username or ""), urllib.parse.unquote(p.password or "")
        self.home = p.path.lstrip("/") or "ashurbanipal"
        self.options = work / "mysql-client.cnf"
        self.warehouse_existed = False
        self.warehouse_fks: list[tuple[str, ...]] = []

    def mysql(self, *args: str, stdin=None, db: str | None = None) -> str:
        cmd = ["mysql", f"--defaults-extra-file={self.options}", "-N", *([db] if db else []), *args]
        return run(cmd, capture_output=True, text=True, stdin=stdin).stdout

    def setup(self, checkout: Path) -> None:
        fd = os.open(self.options, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(f"[client]\nhost={self.host}\nport={self.port}\nuser={self.user}\npassword={self.password}\n")
        # The seed recreates `warehouse` with foreign keys into the database that loads it.
        self.warehouse_existed = bool(self.mysql("-e", "show databases like 'warehouse'").strip())
        rows = self.mysql(
            "-e",
            "select table_name, constraint_name, column_name, referenced_table_schema, referenced_table_name, "
            "referenced_column_name from information_schema.key_column_usage where table_schema = 'warehouse' "
            "and referenced_table_schema is not null and referenced_table_schema <> 'warehouse'",
        )
        self.warehouse_fks = [tuple(line.split("\t")) for line in rows.splitlines() if line]
        self.mysql("-e", f"drop database if exists `{SCRATCH_DB}`; create database `{SCRATCH_DB}`")
        with open(checkout / "conformance/seed/seed.mysql.sql") as seed:
            self.mysql(stdin=seed, db=SCRATCH_DB)
        with open(TOOL / "perf_events.mysql.sql") as events:
            self.mysql(stdin=events, db=SCRATCH_DB)

    def teardown(self) -> None:
        if not self.options.exists():
            return
        try:
            if not self.warehouse_existed:
                self.mysql("-e", "drop database if exists `warehouse`")
            for table, name, column, schema, ref_table, ref_column in self.warehouse_fks:
                self.mysql(
                    "-e",
                    f"alter table `warehouse`.`{table}` drop foreign key `{name}`; "
                    f"alter table `warehouse`.`{table}` add constraint `{name}` foreign key (`{column}`) "
                    f"references `{schema}`.`{ref_table}`(`{ref_column}`)",
                )
            self.mysql("-e", f"drop database if exists `{SCRATCH_DB}`")
        finally:
            self.options.unlink()

    def version(self) -> str:
        return self.mysql("-e", "select version()").strip()

    def proxied(self, proxy_port: int) -> dict[str, str]:
        user, password = urllib.parse.quote(self.user, safe=""), urllib.parse.quote(self.password, safe="")
        return {
            "url": f"mysql://{user}:{password}@127.0.0.1:{proxy_port}/{SCRATCH_DB}",
            "jdbc": f"jdbc:mysql://127.0.0.1:{proxy_port}/{SCRATCH_DB}?sslMode=DISABLED&allowPublicKeyRetrieval=true",
        }


# ---------------------------------------------------------------- ports


def build(checkout: Path, work: Path, ports: list[str]) -> None:
    impl = checkout / "implementations"
    bins = work / "bin"
    bins.mkdir(parents=True, exist_ok=True)
    say("syncing the frontend into the ports")
    run([str(checkout / "tools/sync-ports-frontend.sh")], cwd=checkout, stdout=subprocess.DEVNULL)
    if "rust" in ports:
        say("building the Rust demo (release, with MySQL)")
        env = {**os.environ, "CARGO_TARGET_DIR": str(work / "target")}
        run(
            [
                "cargo",
                "build",
                "-q",
                "--release",
                "-p",
                "ashurbanipal-axum",
                "--example",
                "demo",
                "--features",
                "mysql",
            ],
            cwd=impl / "rust",
            env=env,
        )
        (bins / "rust-demo").write_bytes((work / "target/release/examples/demo").read_bytes())
        (bins / "rust-demo").chmod(0o755)
    if "go" in ports:
        say("building the Go demo (with MySQL)")
        run(["go", "build", "-tags", "mysql", "-o", str(bins / "go-demo"), "./cmd/demo"], cwd=impl / "go-nethttp")
    if "node" in ports:
        say("installing Node dependencies")
        run(["pnpm", "install", "--frozen-lockfile", "--silent"], cwd=impl / "node-express")
    if "flask" in ports:
        say("syncing the Flask environment")
        run(["uv", "sync", "-q", "--extra", "dev"], cwd=impl / "flask-python")
    if "spring" in ports:
        say("building the Spring demo jar")
        run(["./gradlew", "-q", ":demo:bootJar"], cwd=impl / "spring-boot-starter")


def demo_command(port: str, engine, checkout: Path, work: Path, http_port: int, proxy_port: int):
    impl = checkout / "implementations"
    dsn = engine.proxied(proxy_port)
    env = {k: v for k, v in os.environ.items() if k not in DEMO_ENV_DROP and not k.startswith("CONFORMANCE_")}
    env["PORT"] = str(http_port)
    mysql = engine.name == "mysql"
    if port == "rust":
        env.update(
            DB_BACKEND=engine.name, RUST_LOG="warn", DATABASE_URL=dsn["url"] + ("?ssl-mode=disabled" if mysql else "")
        )
        return [str(work / "bin/rust-demo")], checkout, env
    if port == "go":
        env.update(DB_BACKEND=engine.name, **({"MYSQL_URL": dsn["url"]} if mysql else {"DATABASE_URL": dsn["url"]}))
        return [str(work / "bin/go-demo")], checkout, env
    if port == "node":
        env.update(DB_BACKEND=engine.name, **({"MYSQL_URL": dsn["url"]} if mysql else {"DATABASE_URL": dsn["url"]}))
        return ["node_modules/.bin/tsx", "demo/main.ts"], impl / "node-express", env
    if port == "flask":
        env.update(
            ASHURBANIPAL_BACKEND=engine.name,
            **({"MYSQL_TEST_URL": dsn["url"]} if mysql else {"DATABASE_URL": dsn["url"]}),
        )
        return [".venv/bin/python", str(TOOL / "flask_demo.py")], impl / "flask-python", env
    if port == "spring":
        spring = impl / "spring-boot-starter"
        jar = next(
            p for p in sorted((spring / "demo/build/libs").glob("demo-*.jar")) if not p.name.endswith("-plain.jar")
        )
        env.update(
            SPRING_DATASOURCE_URL=dsn["jdbc"],
            SPRING_DATASOURCE_USERNAME=engine.user,
            SPRING_DATASOURCE_PASSWORD=engine.password,
            ASHURBANIPAL_ENABLED="true",
        )
        if mysql:
            env["SPRING_PROFILES_ACTIVE"] = "backend-mysql"
        return ["java", "-jar", str(jar)], spring, env
    raise ValueError(port)


# ---------------------------------------------------------------- measuring


class Client:
    def __init__(self, port: int) -> None:
        self.port = port
        self.conn = http.client.HTTPConnection("127.0.0.1", port, timeout=60)

    def get(self, path: str) -> tuple[float, int]:
        start = time.perf_counter()
        try:
            self.conn.request("GET", PREFIX + path)
            response = self.conn.getresponse()
            response.read()
        except (http.client.HTTPException, OSError):
            self.conn.close()
            self.conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=60)
            raise
        return time.perf_counter() - start, response.status


def control(path: str) -> dict:
    with urllib.request.urlopen(f"http://127.0.0.1:{CONTROL_PORT}{path}") as response:
        return json.load(response)


def port_free(port: int) -> bool:
    import socket

    with socket.socket() as s:
        return s.connect_ex(("127.0.0.1", port)) != 0


def wait_until_serving(port: int, process: subprocess.Popen, name: str) -> None:
    deadline = time.monotonic() + 240
    while time.monotonic() < deadline:
        if process.poll() is not None:
            sys.exit(f"{name} demo exited with {process.returncode}; see its log")
        with contextlib.suppress(Exception):
            if Client(port).get("/sources")[1] == 200:
                return
        time.sleep(1)
    sys.exit(f"{name} demo did not answer within 240 s")


def count_calls(apps: dict[str, int], repeats: int = 5) -> dict:
    """Round trips and new connections per call, one request at a time, after a warm-up."""
    out: dict = {}
    for app, http_port in apps.items():
        client = Client(http_port)
        out[app] = {}
        for label, path in CALLS:
            for _ in range(2):
                status = client.get(path)[1]
                if status != 200:
                    sys.exit(f"{app} {label}: HTTP {status}")
            # The median of single requests, so a pool's occasional background check doesn't skew it.
            samples = []
            for _ in range(repeats):
                time.sleep(0.2)
                before = control("/stats")["stats"][app]
                client.get(path)
                time.sleep(0.2)
                after = control("/stats")["stats"][app]
                samples.append({k: after[k] - before[k] for k in ("round_trips", "connections", "statements")})
            row: dict = {k: statistics.median(x[k] for x in samples) for k in samples[0]}
            control("/log?on=1")
            client.get(path)
            time.sleep(0.3)
            row["log"] = control("/stats")["stats"][app]["log"]
            control("/log?on=0")
            out[app][label] = row
    return out


def time_call(port: int, path: str, sequential: int, clients: int, per_client: int) -> dict:
    client = Client(port)
    client.get(path)
    seq = []
    for _ in range(sequential):
        elapsed, status = client.get(path)
        seq.append(elapsed if status == 200 else None)
    conc: list[float] = []
    errors: list = [None for v in seq if v is None]
    barrier = threading.Barrier(clients)

    def worker() -> None:
        c = Client(port)
        barrier.wait()
        for _ in range(per_client):
            try:
                elapsed, status = c.get(path)
                (conc if status == 200 else errors).append(elapsed if status == 200 else status)
            except Exception as e:  # noqa: BLE001
                errors.append(repr(e))

    threads = [threading.Thread(target=worker) for _ in range(clients)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    return {"seq": [v for v in seq if v is not None], "conc": conc, "errors": errors}


def time_calls(apps: dict[str, int], delays: list[str], rounds: int, sequential: int, clients: int, per_client: int):
    out: dict = {}
    for delay in delays:
        control(f"/delay?ms={delay}")
        cells = out[delay] = {app: {label: {"seq": [], "conc": [], "errors": []} for label, _ in CALLS} for app in apps}
        for round_no in range(rounds):
            order = list(apps)
            random.shuffle(order)
            for app in order:
                for label, path in CALLS:
                    sample = time_call(apps[app], path, sequential, clients, per_client)
                    for key in ("seq", "conc", "errors"):
                        cells[app][label][key] += sample[key]
            say(f"  delay {delay} ms, round {round_no + 1}/{rounds} done")
    control("/delay?ms=0")
    return out


# ---------------------------------------------------------------- one engine


@contextlib.contextmanager
def started(cmd: list[str], cwd: Path, env: dict, log_path: Path):
    with open(log_path, "w") as log:
        process = subprocess.Popen(cmd, cwd=cwd, env=env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            yield process
        finally:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(10)
            except subprocess.TimeoutExpired:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)
                process.wait()


def bench_engine(engine, checkout: Path, work: Path, args) -> dict:
    ports = args.ports
    http_ports = {p: HTTP_BASE + i for i, p in enumerate(ports)}
    proxy_ports = {p: PROXY_BASE + i for i, p in enumerate(ports)}
    busy = [p for p in [CONTROL_PORT, *http_ports.values(), *proxy_ports.values()] if not port_free(p)]
    if busy:
        sys.exit(f"ports already in use: {busy}")
    say(f"{engine.name}: loading the seed and the 500,000-row table into {SCRATCH_DB}")
    try:
        engine.setup(checkout)
        listeners = [f"{p}={proxy_ports[p]}" for p in ports]
        proxy_cmd = [
            sys.executable,
            "-I",
            str(TOOL / "proxy.py"),
            engine.protocol,
            engine.host,
            str(engine.port),
            str(CONTROL_PORT),
            *listeners,
        ]
        with contextlib.ExitStack() as stack:
            stack.enter_context(started(proxy_cmd, TOOL, dict(os.environ), work / f"proxy-{engine.name}.log"))
            time.sleep(1)
            for p in ports:
                cmd, cwd, env = demo_command(p, engine, checkout, work, http_ports[p], proxy_ports[p])
                say(f"{engine.name}: starting the {p} demo on port {http_ports[p]}")
                process = stack.enter_context(started(cmd, cwd, env, work / f"{p}-{engine.name}.log"))
                wait_until_serving(http_ports[p], process, p)
            for p in ports:  # pools fill and JIT warms before anything is measured
                client = Client(http_ports[p])
                for _ in range(10):
                    with contextlib.suppress(Exception):
                        client.get(CALLS[3][1])
            tls = {p: s["tls"] for p, s in control("/stats")["stats"].items() if s["tls"]}
            if tls:
                sys.exit(f"{engine.name}: these demos used TLS, so their traffic can't be counted: {tls}")
            say(f"{engine.name}: counting round trips")
            counts = count_calls(http_ports)
            say(f"{engine.name}: timing requests at {', '.join(args.delays)} ms one-way delay")
            timings = time_calls(http_ports, args.delays, args.rounds, args.sequential, args.clients, args.per_client)
            return {"version": engine.version(), "counts": counts, "timings": timings}
    finally:
        say(f"{engine.name}: dropping {SCRATCH_DB}")
        engine.teardown()


# ---------------------------------------------------------------- results


def summarize(raw: dict) -> dict:
    engines = {}
    for name, result in raw["engines"].items():
        counts = result["counts"]
        ms: dict = {}
        for delay, cells in result["timings"].items():
            ms[delay] = {}
            for app, calls in cells.items():
                ms[delay][app] = {}
                for label, d in calls.items():
                    seq, conc = sorted(d["seq"]), sorted(d["conc"])
                    ms[delay][app][label] = {
                        "median": round(statistics.median(seq) * 1000, 2) if seq else None,
                        "p95": round(seq[max(0, int(len(seq) * 0.95) - 1)] * 1000, 2) if seq else None,
                        "concurrent_median": round(statistics.median(conc) * 1000, 2) if conc else None,
                        "errors": len(d["errors"]),
                    }
        engines[name] = {
            "server_version": result["version"],
            "round_trips": {a: {c: v["round_trips"] for c, v in calls.items()} for a, calls in counts.items()},
            "new_connections": {a: {c: v["connections"] for c, v in calls.items()} for a, calls in counts.items()},
            "ms": ms,
        }
    return {"meta": raw["meta"], "engines": engines}


def report(summary: dict, baseline: dict | None) -> str:
    def change(now, before, exact: bool) -> str:
        if before is None or now is None:
            return f"{now:g}" if isinstance(now, (int, float)) else "—"
        if exact:
            return f"{now:g}" if now == before else f"**{now:g}** (was {before:g})"
        pct = (now - before) / before * 100 if before else 0
        return f"{now:.1f}" if abs(pct) < 10 else f"{now:.1f} ({pct:+.0f}%)"

    meta = summary["meta"]
    lines = [f"# DB round trips and request time — {meta['label']}", ""]
    lines.append(
        f"Checkout `{meta['commit']}`{' (uncommitted changes)' if meta['dirty'] else ''}, {meta['date']}, "
        f"{meta['cpu']} × {meta['cpus']}."
    )
    if baseline:
        bm = baseline["meta"]
        lines.append(
            f"Compared with the baseline from `{bm['commit']}` ({bm['date']}): round-trip changes in bold, "
            "times shown with their change when it is 10% or more."
        )
    for engine, data in summary["engines"].items():
        base = (baseline or {}).get("engines", {}).get(engine, {})
        apps = list(data["round_trips"])
        lines += ["", f"## {engine} {data['server_version']}", "", "### Round trips per call", ""]
        lines += ["| call | " + " | ".join(apps) + " |", "|---|" + "---:|" * len(apps)]
        for label, _ in CALLS:
            cells = []
            for a in apps:
                now = data["round_trips"][a][label]
                cell = change(now, base.get("round_trips", {}).get(a, {}).get(label), exact=True)
                if data["new_connections"][a][label]:
                    cell += f" +{data['new_connections'][a][label]:g} conn"
                cells.append(cell)
            lines.append(f"| {label} | " + " | ".join(cells) + " |")
        for delay, cells_by_app in data["ms"].items():
            lines += ["", f"### Median ms, one request at a time — {delay} ms added each way", ""]
            lines += ["| call | " + " | ".join(apps) + " |", "|---|" + "---:|" * len(apps)]
            for label, _ in CALLS:
                cells = []
                for a in apps:
                    cell = cells_by_app[a][label]
                    before = base.get("ms", {}).get(delay, {}).get(a, {}).get(label, {}).get("median")
                    text = change(cell["median"], before, exact=False)
                    cells.append(text + (f" ⚠{cell['errors']} errors" if cell["errors"] else ""))
                lines.append(f"| {label} | " + " | ".join(cells) + " |")
    return "\n".join(lines) + "\n"


def git(checkout: Path, *args: str) -> str:
    return subprocess.run(["git", *args], check=False, cwd=checkout, capture_output=True, text=True).stdout.strip()


def cpu_model() -> str:
    with contextlib.suppress(OSError):
        for line in Path("/proc/cpuinfo").read_text().splitlines():
            if line.startswith("model name"):
                return line.split(":", 1)[1].strip()
    return platform.processor() or platform.machine()


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--checkout", type=Path, default=TOOL_REPO, help="repository checkout whose demos to measure")
    ap.add_argument("--engines", default="postgres,mysql")
    ap.add_argument("--ports", default=",".join(ALL_PORTS))
    ap.add_argument("--delays", default="0,0.25,0.75", help="one-way delays in ms")
    ap.add_argument("--rounds", type=int, default=3)
    ap.add_argument("--sequential", type=int, default=10, help="one-at-a-time requests per call per round")
    ap.add_argument("--clients", type=int, default=8)
    ap.add_argument("--per-client", type=int, default=3)
    ap.add_argument("--label", default="run")
    ap.add_argument("--skip-build", action="store_true")
    ap.add_argument("--save-baseline", action="store_true", help="also write this run's summary to baseline.json")
    args = ap.parse_args()
    args.ports = [p for p in args.ports.split(",") if p]
    args.delays = [d for d in args.delays.split(",") if d]
    checkout = args.checkout.resolve()
    work = Path(tempfile.gettempdir()) / "ashurbanipal-db-perf" / hashlib.sha1(str(checkout).encode()).hexdigest()[:10]
    work.mkdir(parents=True, exist_ok=True)

    if not args.skip_build:
        build(checkout, work, args.ports)
    started_at = datetime.datetime.now(datetime.UTC)
    raw = {
        "meta": {
            "label": args.label,
            "date": started_at.strftime("%Y-%m-%d %H:%M UTC"),
            "commit": git(checkout, "rev-parse", "--short", "HEAD"),
            "dirty": bool(git(checkout, "status", "--porcelain", "--untracked-files=no", "--", ".", ":!tools/db-perf")),
            "cpu": cpu_model(),
            "cpus": os.cpu_count(),
            "delays_ms_one_way": args.delays,
            "rounds": args.rounds,
            "sequential": args.sequential,
            "clients": args.clients,
            "per_client": args.per_client,
        },
        "engines": {},
    }
    engines = {"postgres": lambda: Postgres(), "mysql": lambda: MySql(work)}
    for name in args.engines.split(","):
        raw["engines"][name] = bench_engine(engines[name](), checkout, work, args)

    results = TOOL / "results"
    results.mkdir(exist_ok=True)
    stem = f"{args.label}-{started_at.strftime('%Y%m%dT%H%M')}"
    summary = summarize(raw)
    baseline_path = TOOL / "baseline.json"
    baseline = json.loads(baseline_path.read_text()) if baseline_path.exists() else None
    (results / f"{stem}.json").write_text(json.dumps(raw, indent=1))
    text = report(summary, baseline)
    (results / f"{stem}.md").write_text(text)
    if args.save_baseline:
        baseline_path.write_text(json.dumps(summary, indent=1) + "\n")
        say(f"wrote {baseline_path.relative_to(TOOL_REPO)}")
    print(text)
    say(f"wrote {(results / stem).relative_to(TOOL_REPO)}.{{json,md}}")


if __name__ == "__main__":
    main()
