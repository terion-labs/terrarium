"""Select an image tag inside the system instance before replacing its Compose file."""

import re
import sys
from pathlib import Path


def select_version(database, compose, fresh, legacy, override):
    if override:
        return override

    # Before the version was saved to dqlite, the managed Compose file was the
    # only record of an operator's chosen version. Do not emit its credentials.
    if compose.exists():
        versions = set()
        services = set()
        image = re.compile(
            r"""^\s*image:\s*["']?ghcr\.io/zitadel/(zitadel(?:-login)?):"""
            r"""([\w.-]+)(?:@sha256:[0-9a-f]{64})?["']?\s*$"""
        )
        with compose.open() as stream:
            for line in stream:
                match = image.fullmatch(line)
                if match:
                    services.add(match[1])
                    versions.add(match[2])
        if services != {"zitadel", "zitadel-login"} or len(versions) != 1:
            sys.exit("Cannot identify matching ZITADEL images. Inspect the guest stack and set terrarium_zitadel_version explicitly.")
        return versions.pop()

    if (database / "PG_VERSION").is_file():
        return legacy
    # Missing or inaccessible data directories and partially populated databases
    # are not proof of a fresh install.
    if any(database.iterdir()):
        sys.exit("Unrecognized ZITADEL database directory. Inspect the existing data before selecting a release.")
    return fresh


if __name__ == "__main__":
    selected = select_version(Path(sys.argv[1]), Path(sys.argv[2]), *sys.argv[3:])
    if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}", selected):
        sys.exit("Invalid terrarium_zitadel_version. Specify a container image tag.")
    print(selected)
