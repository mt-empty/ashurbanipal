"""Read-only web UI for browsing the host's database tables, as a Flask
blueprint (`spec/protocol.md`).

Usage:

    from psycopg_pool import ConnectionPool

    from ashurbanipal import router, Config
    from ashurbanipal.db.postgres import PgSource

    config = Config(enabled=True)
    source = PgSource(ConnectionPool(os.environ["DATABASE_URL"], open=True))
    app.register_blueprint(router(config, [("primary", source)]))

Backend modules are not imported here, so importing this package alone needs
no database driver.
"""

from .config import Config, Instance, Limits, Sibling
from .db import DbSource
from .routes import router

__all__ = ["Config", "DbSource", "Instance", "Limits", "Sibling", "router"]
