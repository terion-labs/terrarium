"""Migrate saved Terrarium image references after the GHCR publisher move."""

import json
import re


def terrarium_image_publisher(image):
    """Keep custom images and pinned content intact; move only our two mirrors."""
    return re.sub(
        r"^ghcr\.io/terion-name/(?=terrarium-dhi-(?:oauth2-proxy|postgres)(?:[:@]|$))",
        "ghcr.io/terion-labs/",
        image,
    )


def terrarium_has_dhi_credentials(document):
    """A Docker Hub login alone does not give the guest credentials for dhi.io."""
    try:
        config = json.loads(document)
    except (ValueError, TypeError):
        return False
    auths = config.get("auths") if isinstance(config, dict) else None
    if not isinstance(auths, dict):
        return False
    return any(
        re.fullmatch(r"(?:https?://)?dhi\.io(?:/v[12])?/?", registry)
        and isinstance(auth, dict)
        and (auth.get("auth") or auth.get("identitytoken") or auth.get("registrytoken"))
        for registry, auth in auths.items()
    )


class FilterModule:
    def filters(self):
        return {
            "terrarium_image_publisher": terrarium_image_publisher,
            "terrarium_has_dhi_credentials": terrarium_has_dhi_credentials,
        }
