"""Compare provider discovery without logging arbitrary upstream responses."""

import json


def terrarium_discovery_matches(document, expected):
    try:
        data = json.loads(document)
    except (ValueError, TypeError):
        return False
    issuer = data.get("issuer") if isinstance(data, dict) else None
    return isinstance(issuer, str) and bool(expected) and issuer.rstrip("/") == expected.rstrip("/")


class FilterModule:
    def filters(self):
        return {"terrarium_discovery_matches": terrarium_discovery_matches}
