#!/usr/bin/env python3
"""Apply pilot-only settings to a freshly generated Synapse homeserver.yaml.

Run this inside the pinned Synapse image, which supplies PyYAML. Secrets and
signing keys are generated on the VPS and must never be copied into this repo.
"""

from pathlib import Path

import yaml


DATA = Path("/data")
CONFIG = DATA / "homeserver.yaml"
PASSWORD = Path("/secrets/postgres_password")
SERVER_NAME = "matrix-stage.gtkrab.net"


def main() -> None:
    config = yaml.safe_load(CONFIG.read_text())
    if config.get("server_name") != SERVER_NAME:
        raise SystemExit("Refusing to modify a different Synapse server")
    if config.get("database", {}).get("name") != "sqlite3":
        raise SystemExit("Refusing to reconfigure an existing database")

    config.update(
        {
            "public_baseurl": f"https://{SERVER_NAME}/",
            "report_stats": False,
            "enable_registration": False,
            "allow_guest_access": False,
            "allow_public_rooms_without_auth": False,
            "allow_public_rooms_over_federation": False,
            "encryption_enabled_by_default_for_room_type": "all",
            "url_preview_enabled": False,
            "max_upload_size": "20M",
            "database": {
                "name": "psycopg2",
                "txn_limit": 10000,
                "args": {
                    "user": "synapse",
                    "password": PASSWORD.read_text().strip(),
                    "dbname": "synapse",
                    "host": "postgres",
                    "port": 5432,
                    "cp_min": 2,
                    "cp_max": 5,
                },
            },
            "listeners": [
                {
                    "port": 8008,
                    "tls": False,
                    "type": "http",
                    "x_forwarded": True,
                    "resources": [{"names": ["client"], "compress": False}],
                }
            ],
        }
    )
    CONFIG.write_text(yaml.safe_dump(config, sort_keys=False))
    CONFIG.chmod(0o600)


if __name__ == "__main__":
    main()
