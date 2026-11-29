# ashurbanipal-flask

A read-only database browser you mount inside your [Flask](https://flask.palletsprojects.com) app. Part of [Ashurbanipal](https://github.com/mt-empty/ashurbanipal).

Requires Python 3.12+ and Flask 3.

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

from ashurbanipal import Config, router
from ashurbanipal.db.postgres import PgSource

app = Flask(__name__)
# your own routes

config = Config(enabled=True)
source = PgSource(dsn=os.environ["DATABASE_URL"])
app.register_blueprint(router(config, [("primary", source)]))
```

Run `flask run` and open <http://localhost:5000/__ashurbanipal>.

## Turn it on

`enabled` defaults to `False`. For example, read it from an environment variable:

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

## MySQL, MariaDB, or SQLite

```python
from ashurbanipal.db.mysql import MySqlSource, connect_kwargs_from_url

source = MySqlSource(**connect_kwargs_from_url(os.environ["MYSQL_URL"]))  # mysql://user:pass@host:3306/db
```

`MySqlSource` also takes `pymysql.connect()` keyword arguments, for example `MySqlSource(host="localhost", user="app", password="...", database="app")`.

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
        ("orders", PgSource(dsn=os.environ["ORDERS_DATABASE_URL"])),
        ("billing", PgSource(dsn=os.environ["BILLING_DATABASE_URL"])),
    ],
)
```

## Configuration

```python
from ashurbanipal import Config, Limits

config = Config(
    enabled=True,
    allowed_hosts=["localhost"],
    limits=Limits(default_page_size=50, max_page_size=100, query_timeout_secs=5),  # optional; the defaults
)

app.register_blueprint(router(config, sources, mount="/__ashurbanipal"))  # mount is optional
```

The other options are `instance` and `siblings`. Import `Instance` and `Sibling` from `ashurbanipal`. The [configuration table](https://github.com/mt-empty/ashurbanipal#configuration) lists them all.

## See also

- [Live demo](https://mt-empty.github.io/ashurbanipal/demo/live/)
