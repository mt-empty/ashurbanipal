"""Ashurbanipal — Flask port. `spec/protocol.md` + `spec/openapi.yaml`
peer to the Rust/Spring/Go/Node implementations (see `PORTING.md`).

Usage, mirroring every other port's `router(config, sources)`:

    from psycopg_pool import ConnectionPool

    from ashurbanipal import router, Config
    from ashurbanipal.db.postgres import PgSource

    config = Config(enabled=True)
    source = PgSource(ConnectionPool(os.environ["DATABASE_URL"], open=True))
    app.register_blueprint(router(config, [("primary", source)]))

Backend modules (`ashurbanipal.db.postgres`/`.sqlite`/`.mysql`) are not
imported here — each pulls in its own driver dependency (psycopg, stdlib
sqlite3, PyMySQL), so importing this package alone never requires all
three to be installed.
"""

from .config import Config, Instance, Limits, Sibling
from .db import DbSource
from .routes import router

__all__ = ["Config", "DbSource", "Instance", "Limits", "Sibling", "router"]
