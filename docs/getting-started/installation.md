# Installation

## Requirements

Use a fresh Ubuntu Server 24.04 or 26.04 LTS host with root access and a working SSH key. Check that you can reach the provider console before changing SSH settings.

::: warning Review the storage target first
On a single disk, choose **file** and reserve enough space for snapshots and recovery. For a dedicated empty volume, compare its stable device ID and size with your provider console. Initialization writes to the selected device. Back up existing data before proceeding.
:::

## Recommended install

Run the interactive installer as root. Review the device plan before approving it.

```bash
curl -fsSL https://github.com/terion-labs/terrarium/releases/latest/download/install.sh | bash
```

The installer verifies the release and unpacks the CLI and Ansible files under `/opt/terrarium`. A missing release stops the install. Source builds require an explicit branch such as `--ref main`.

::: details Provider setup, image registries and build requirements
See the [provider guides](../providers/) for volume setup. Terrarium supports Docker Hardened Images, public GHCR mirrors and pinned fallback images. Review [container image sources](#container-image-sources) if your organization restricts registries.

On Ubuntu 26.04 the installer builds the Cockpit ZFS binding for Python 3.14. Allow access to GitHub and PyPI. Ubuntu 24.04 uses the distribution package and Python 3.12.
:::

If you want to pin a specific release instead of `latest`, use the tagged asset directly:

```bash
curl -fsSL https://github.com/terion-labs/terrarium/releases/download/0.0.40/install.sh | bash
```

## Install Modes

For unattended installation, provide real contact addresses in your environment. This example creates a file-backed pool.

```bash
curl -fsSL https://github.com/terion-labs/terrarium/releases/latest/download/install.sh | bash -s -- \
  --non-interactive \
  --email "${ADMIN_EMAIL:?Set your administrator email}" \
  --acme-email "${ACME_EMAIL:?Set your certificate contact email}" \
  --idp local \
  --idp-provider zitadel \
  --generate-root-pwd \
  --storage-mode file \
  --yes
```

### Identity Provider Examples

Use the compatibility default local ZITADEL:

```bash
terrariumctl install --idp local --idp-provider zitadel
```

Use local Logto instead:

```bash
terrariumctl install --idp local --idp-provider logto
```

Choose local ZITADEL when you want the lower-resource local IDP. Choose local Logto when you prefer richer identity functionality and a more polished admin/user experience; it is the heavier local option because it provides more of that product surface. With local Logto, Terrarium runs Logto and Postgres in the managed IDP system instance, seeds Logto unattended, and provisions the Terrarium OIDC clients during `terrariumctl idp sync`. The bootstrap admin email defaults to your Terrarium contact email and the username defaults to `terrarium_admin`; override them with `--logto-admin-email` and `--logto-admin-username`.

Use external generic OIDC, preserving the existing `groups` claim and `openid profile email` scope defaults:

```bash
terrariumctl install --idp oidc \
  --oidc https://issuer.example.com \
  --oidc-client terrarium \
  --oidc-secret-file /root/terrarium-oidc-secret \
  --admin-group terrarium-admins
```

Use external Logto or Logto Cloud, which defaults to the `roles` claim and `openid profile email roles` scopes:

```bash
terrariumctl install --idp oidc --idp-provider logto \
  --oidc https://tenant.logto.app/oidc \
  --oidc-client terrarium \
  --oidc-secret-file /root/terrarium-oidc-secret \
  --admin-group terrarium-admins
```

## Storage Modes

Terrarium supports three storage modes:

- `disk`
  Use a dedicated non-root disk for the ZFS pool. This is the recommended production setup.
- `partition`
  Use an existing unused partition or allocatable free space on a non-root disk.
- `file`
  Create a file-backed ZFS pool on the root filesystem. This is the fallback when there is no extra disk.

### Reviewing an allocation

Run the bundled CLI as root with ZFS tools available. Planning reads inventory and prints JSON. The plan cannot be replayed.

```bash
trm storage plan --storage-mode file --storage-size 64G
trm storage plan --storage-mode disk --storage-source "/dev/disk/by-id/${VOLUME_ID:?Check the provider volume ID}"
```

Use the same flags for installation. In unattended disk or partition mode, both `--storage-source` and `--yes` are required. Confirm the provider's volume ID before authorizing. A device with no recognized signatures can still contain raw data. The installer repeats its checks immediately before allocation.

- Automatic selection requires exactly one eligible blank disk. Root devices, mounted devices, active storage members and devices with holders are excluded.
- To use existing GPT free space, explicitly select a disk with one eligible extent. To use a blank partition, select the partition itself. `--storage-size` limits the size of a new partition. No existing filesystem is resized.
- File mode creates a new sparse file and refuses an existing image. Leave enough capacity for the host as the pool grows.

### Verifying existing storage

Run `trm storage verify` to inspect the local pool GUID, vdev and partition UUID. Each member keeps its own record in `/var/lib/terrarium/storage/identity.json`. On the first upgrade from an older release, Terrarium checks the local LXD ZFS registration before recording the identity. To do that manually, review the output before using `trm storage verify --remember`.

Reconfigure and update never allocate storage. If a pool is missing or its identity changes, inspect `zpool status -LP` and the read-only output of `zpool import`. For file-backed pools, also check `zpool import -d /var/lib/terrarium/storage`. Restore access to the original pool and verify it before retrying.

## First Decisions During Install

The installer will guide you through:

- Contact email and ACME email for SSL certificates.
- Root password setup for Cockpit when the host does not already have a usable local root password.
- Domain setup (custom domain or default `traefik.me`).
- IDP mode:
  - `local` for a self-hosted provider
  - `oidc` for an external OIDC provider
- IDP provider:
  - `zitadel` is the compatibility default for local installs
  - `logto` selects local Logto or external Logto/Logto Cloud defaults
- Local Logto bootstrap email and username when `--idp-provider logto` is selected.
- Storage mode and storage source.
- Optional S3 archive backups.
- Optional syncoid replication.

Terrarium also verifies the most failure-prone integrations while you configure them:

- Password and secret prompts are masked in interactive mode.
- External OIDC settings are probed against the issuer, callback flow, and client credentials before install continues. External Logto uses the same verification path; no Logto Cloud management credential is required for normal Terrarium runtime config.
- S3 settings are tested with a real write/delete probe against the configured bucket.

## Container Image Sources

Terrarium pins the upstream oauth2-proxy and local identity-provider Postgres image sources by digest where Terrarium manages those images. The default source order is:

- upstream Docker Hardened Images from `dhi.io` when Docker registry credentials exist on the host.
- Terrarium's GHCR mirror of those same DHI multi-arch indexes when upstream DHI credentials are not present.
- the pinned public upstream images when `terrarium_docker_hardened_images` or `terrarium_docker_hardened_image_mirrors` is disabled.

The GHCR mirror is refreshed by CI with Docker Hub credentials, copies every platform in the pinned index, and verifies the copied index and required `linux/amd64` and `linux/arm64` manifests before publishing.

In interactive mode, failed verification sends you back to the relevant prompts. In non-interactive mode, install exits with an error instead of persisting broken settings.

For non-interactive automation, use generated or file-based secret inputs so secrets do not travel through shell history or process arguments:

- `--generate-root-pwd`
- `--root-pwd-file`
- `--oidc-secret-file`
- `--lxd-oidc-secret-file` when using a separate LXD OIDC client
- `--s3-secret-key-file`

## After Install

Terrarium keeps:

- the installed Terrarium bundle at `/opt/terrarium`
- the canonical config in LXD's dqlite-backed `terrarium-system` project after LXD is initialized
- canonical config in LXD's dqlite-backed store, with an optional root-only YAML export available through `terrariumctl config export`

From there, the main commands you will use are:

- `terrariumctl status`
- `terrariumctl set ...`
- `terrariumctl proxy sync`
- `terrariumctl backup ...`

For full command details, see [terrariumctl Reference](../reference/terrariumctl.md).

## VM host requirements

Installing Terrarium does not require VM support. To run Linux VMs, the host must expose hardware virtualization to LXD, including `/dev/kvm`. On a cloud VM this requires nested virtualization from the provider. Check `trm status` on the actual host; a provider or instance-family name alone does not prove support. Managed profiles `vm` and `vm-dev` are installed and updated alongside the container profiles. See [virtual machines](./virtual-machines.md).
