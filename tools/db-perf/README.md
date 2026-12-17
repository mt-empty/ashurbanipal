# Database round-trip benchmark

Counts the database round trips each port makes per API call, and times each
call under simulated network delay between the port and its database. It
runs every port's demo on Postgres and MySQL, against a 500,000-row,
16-column table, so a change can be compared with the committed baseline.

```sh
mise run db:perf                                      # every port, Postgres and MySQL, about 10 minutes
mise run db:perf -- --engines postgres --ports rust,go --rounds 1
mise run db:perf -- --label my-change                 # names the results files
mise run db:perf -- --save-baseline                   # also replaces baseline.json
mise run db:perf -- --checkout ../other-worktree      # measure another checkout's demos
```

| Option | Effect |
|---|---|
| `--engines` | `postgres`, `mysql` or both (default) |
| `--ports` | Comma-separated subset of `rust,go,node,flask,spring` |
| `--delays` | One-way delays in ms (default `0,0.25,0.75`) |
| `--rounds` | Timing rounds, ports in a new random order each round (default 3) |
| `--sequential` | One-at-a-time requests per call per round (default 10) |
| `--clients`, `--per-client` | Concurrent clients and requests each, per call per round (default 8 × 3) |
| `--skip-build` | Reuse the last build of the same checkout |

It needs `DATABASE_URL` and `MYSQL_TEST_URL`, as the devcontainer sets
them, with `psql` and `mysql` on the path. It uses ports 4750–4754 and
6449–6454.

Results go to `results/<label>-<time>.{json,md}` (git-ignored). The JSON
file keeps every sample and the statements each call sent; the Markdown
file is the report. The report compares with `baseline.json`: changed
round-trip counts are in bold, and times show their change when it is 10%
or more.

## Reading the numbers

Round-trip counts don't depend on the machine, so they compare exactly
between runs. Times do, so compare them only with a baseline from the same
machine; the run details in each results file say which one it was.

| Delay each way | Stands for |
|---|---|
| 0 ms | Database on the same host |
| 0.25 ms | Database in the same cloud availability zone |
| 0.75 ms | Database in another zone of the same region |

A call's time is roughly its own database work plus one round trip at
twice the delay for each round trip it makes.

## How it works

`bench.py`, in order:

1. Builds the Rust and Go demos with MySQL support, the Spring demo jar,
   and the Node and Flask dependencies, after syncing the frontend.
2. Creates the scratch database `ashurbanipal_dbperf`, loads the
   conformance seed, then `perf_events.<engine>.sql`.
3. Starts `proxy.py` between the demos and the database, then each demo
   with its own proxy listener and its default pool settings.
4. Counts round trips per call, one request at a time after a warm-up,
   with no delay.
5. Times every call at each delay, one request at a time and then with
   concurrent clients.
6. Stops everything and drops the scratch database.

On MySQL, the seed recreates the shared `warehouse` database with foreign
keys into the database that loads it. The run puts those foreign keys back
as they were before it started.

## What counts as a round trip

On Postgres, a round trip is any client message sent after the server last
said it was ready. Messages a driver sends together before waiting count
once. On MySQL it is a command that expects a reply. The opening login is
counted under new connections instead.

The proxy can't read encrypted traffic, so every demo connects without
TLS. PyMySQL turns TLS on by itself when the server offers it, so
`flask_demo.py` runs the Flask demo with it off. A run stops if any demo
still used TLS.

`proxy.py` holds each chunk for the delay but lets chunks overlap in
flight, as a network does. The event loop's timer has 1 ms granularity, so
delays shorter than that finish by spinning.
