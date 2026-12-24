# ashurbanipal-flask

A read-only database browser you mount inside your [Flask](https://flask.palletsprojects.com) app. Part of [Ashurbanipal](https://github.com/mt-empty/ashurbanipal).

Requires Python 3.12+ and Flask 3.1.3+.

## Install

Pick the extra for your database:

```sh
uv add 'ashurbanipal-flask[postgres]'   # or: pip install 'ashurbanipal-flask[postgres]'
uv add 'ashurbanipal-flask[mysql]'      # MySQL or MariaDB
uv add ashurbanipal-flask               # SQLite needs no extra
```

## Quick start

```python
import os

from flask import Flask
from psycopg_pool import ConnectionPool

from ashurbanipal import Config, router
from ashurbanipal.db.postgres import PgSource

app = Flask(__name__)
# your own routes

config = Config(enabled=True)
source = PgSource(ConnectionPool(os.environ["DATABASE_URL"], open=True))
app.register_blueprint(router(config, [("primary", source)]))
```

Run `flask run` and open <http://localhost:5000/__ashurbanipal>.

## Turn it on

`enabled` defaults to `False`. To read it from an environment variable:

```python
config = Config(enabled=os.environ.get("ASHURBANIPAL_ENABLED") == "true")
```

## Add auth

Ashurbanipal has no login. Anyone who can reach `/__ashurbanipal` can read every table your app's database user can read. `router()` returns a blueprint. Add your own auth as a hook on it:

```python
from flask import abort

bp = router(config, [("primary", source)])


@bp.before_request
def require_admin():
    if not is_admin():
        abort(401)


app.register_blueprint(bp)
```

To show fewer tables or keep its queries off your app's connections, give the viewer its own pool and database user.

## Response headers

If your service sends a `Content-Security-Policy`, allow inline scripts and inline styles on the viewer's path. If it sends CORS headers, leave them off the viewer's path.

## MySQL, MariaDB, or SQLite

```python
import pymysql
from sqlalchemy.pool import QueuePool

from ashurbanipal.db.mysql import MySqlSource, connect_kwargs_from_url

kwargs = connect_kwargs_from_url(os.environ["MYSQL_URL"])  # mysql://user:pass@host:3306/db
source = MySqlSource(QueuePool(lambda: pymysql.connect(**kwargs), pool_size=5))
```

With Flask-SQLAlchemy on a `mysql+pymysql://` URL, pass its pool: `MySqlSource(db.engine.pool)`.

```python
from ashurbanipal.db.sqlite import SqliteSource

source = SqliteSource(path="app.db")
```

## More than one database

Pass more than one source. The first one is the default:

```python
router(
    config,
    [
        ("orders", PgSource(ConnectionPool(os.environ["ORDERS_DATABASE_URL"], open=True))),
        ("billing", PgSource(ConnectionPool(os.environ["BILLING_DATABASE_URL"], open=True))),
    ],
)
```

## Configuration

Pass these to `Config`, except `mount`:

| Option | Default | What it does |
|--------|---------|--------------|
| `enabled` | `False` | Turns the viewer on. |
| `mount` | `/__ashurbanipal` | Where the viewer is served. An argument to `router()`. |
| `limits.default_page_size` | `50` | Rows per page when the request doesn't say. |
| `limits.max_page_size` | `100` | The most rows a page can have. |
| `limits.query_timeout_secs` | `5` | How long one query may run, in seconds. |
| `allowed_hosts` | empty (no check) | Host names the viewer answers to, as `name` or `name:port`. Other hosts get a 404. |
| `disable_page_compression` | `false` | Sends the UI page uncompressed, even when the browser accepts gzip. |
| `instance` | none | This service's `name` and `label`. |
| `siblings` | none | Other services to show. Each has `name` and `base_url`, and optionally `health_path` and `label`. Without `health_path` it is listed but not checked. |

```python
from ashurbanipal import Config, Instance, Sibling

config = Config(
    enabled=True,
    allowed_hosts=["localhost"],
    instance=Instance(name="orders", label="dev"),
    siblings=[
        Sibling(name="billing", base_url="https://billing.dev.example.com", health_path="/health", label="dev")
    ],
)

app.register_blueprint(router(config, sources, mount="/__ashurbanipal"))
```

## See also

- [Live demo](https://mt-empty.github.io/ashurbanipal/demo/live/)
