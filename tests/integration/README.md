# Real-Infra Integration Suite

This directory contains Terrarium’s real-infrastructure integration harness.

It provisions ephemeral Hetzner Cloud servers and volumes, uses public IP-encoded DNS,
OIDC, S3, and SMB dependencies, installs Terrarium on those hosts, and then
exercises the shipped CLI and runtime features end to end.

The suite is intentionally closer to a release gate than a unit test. It should
exercise Terrarium the way a real operator would:

- install from the built Linux bundle, then use `/usr/local/bin/terrariumctl`
  for post-install work
- use public HTTPS endpoints with normal certificate validation
- drive Cockpit, Traefik, LXD, the selected external OIDC provider, and protected routes through browser or
  HTTP flows instead of bypassing them through internal files
- pass secrets through temporary root-readable files where the product supports
  file-based secret input
- clean all Hetzner, selected provider, and local artifact resources after successful
  runs

## Entry points

```bash
bun run integration:smoke
bun run integration:full
```

Or directly:

```bash
bun run tests/integration/index.ts --suite smoke
bun run tests/integration/index.ts --suite full
```

Useful flags:

```bash
bun run tests/integration/index.ts --suite full --only full
bun run tests/integration/index.ts --suite smoke --keep-on-failure
TERRARIUM_INTEGRATION_OUTPUT_DIR=tests/integration/output/my-run bun run tests/integration/index.ts --cleanup-only
```

The GitHub Actions full workflow checks S3 conditional writes and manifest
readback in its own temporary prefix before provisioning any hosts. Dispatch
it with `only=s3` for that check alone. The runner removes its test objects
after the probe. Full runs also check the installed CLI on both Ubuntu versions.

All cloud workflows share three two-server allocations across branches. Each
Ubuntu version has a smoke allocation, and the two post-smoke jobs take turns
using the third. Let an active run finish cleanup. GitHub can replace a pending
job if another run requests the same allocation. Local runs and resources
retained for debugging also count against the provider quota.

Flags:

- `--suite smoke|full` selects the smoke or full suite.
- `--only <scenario>` narrows execution to the named scenario. The full suite
  registers `smoke` first and `full` second, so `--suite full --only full`
  runs only the slower after-smoke coverage. Invalid names fail before any cloud calls.
- `--keep-on-failure` leaves infrastructure in place after a failure so you can
  inspect the host directly.
- `--reuse-infra` enables reuse hooks where a provider supports them.
- `--release-preflight` requires a signed release candidate. It never compiles
  a replacement when the candidate is unavailable.
- `--cleanup-only` reads the existing output manifest and tears down resources
  without provisioning a new run. Failed deletes return a nonzero exit status
  and remain in the manifest. Retry with the same output directory.

Pinned IP addresses only change DNS resolution. The HTTP and browser checks
still require a valid TLS certificate for each public name.

The two cluster members share the seed's LXD hostname. IP-encoded DNS sends
HTTP-01 challenges only to the seed, so public certificate issuance is checked
on the seed before and after joining. The other member creates a temporary
self-signed certificate for that same hostname. Only its public certificate
reaches the runner, where the joiner's UI and API probes use curl's `--cacert`
and `--resolve`. Both probes still verify the hostname. The harness removes
the certificate, key and Traefik fixture after the probes. System trust stores
are unchanged. Deployments with shared names need a certificate strategy that
works on every ingress member.

## Release preflight

Tag pushes and manual dispatches from the default branch resolve a release tag
to a commit reachable from that branch. A signed candidate contains the pinned
installer, Linux x64 and arm64 ZIPs, `SHA256SUMS` and a Sigstore bundle.
Each ZIP carries its tag, commit, architecture and runtime requirements.
Native runners verify both binaries and install the vendored wheels offline
on Ubuntu 24.04 and 26.04. The cloud matrix uses its configured architecture
(x64 by default). The smoke replica installs the previous stable release,
then tests the previously installed updater against the signed ZIP on Ubuntu
24.04 and the candidate's `install.sh --update` on 26.04. The other hosts install the
candidate directly. The publish job rechecks the tag and the original manifest
digest and publishes these files without rebuilding.

The release workflow sets `TERRARIUM_RELEASE_DIR`, `TERRARIUM_VERSION`,
`TERRARIUM_REVISION` and `TERRARIUM_PREVIOUS_VERSION`. The directory must
contain the original signed assets. For ordinary local cloud runs, install
`zip`, Python 3 and pip alongside Bun. Both paths package only Git-tracked
Ansible files and use the same runtime requirements.

## Smoke vs Full

`smoke` is the high-signal end-to-end release gate. It provisions a replica and
a primary host, installs local ZITADEL, verifies management login surfaces,
checks LXD API/UI access, publishes plain and OIDC-protected routes, verifies
the OVN-backed default LXD workload network, verifies local restore, S3 restore,
syncoid replication, switches to external OIDC,
checks protected-route allow/deny behavior, switches back to local ZITADEL, and
exercises day-2 reconfiguration commands.

`full` starts by running the complete smoke suite, then adds slower and broader
coverage: external-OIDC install from scratch, CIFS host mount usage from an LXD
container, partition-mode install, restore-as-new with `lxd recover`, and
negative verification for bad S3 and OIDC credentials. It also builds a real
two-member LXD/Terrarium cluster, verifies `cluster init`/`token`/`join`,
checks OVN workload reachability across members, and removes a member after
moving a workload away.

## Required environment

By default the harness loads `tests/integration/.env` before reading the process
environment. Set `TERRARIUM_INTEGRATION_ENV_FILE` to point at another env file.

For local runs provide these variables. The cloud workflows generate a fresh SSH key pair per job and do not require stored SSH keys.

- `HCLOUD_TOKEN`
- `HCLOUD_LOCATION`
- `HCLOUD_SERVER_TYPE`
- `HCLOUD_SSH_PRIVATE_KEY`
- `HCLOUD_SSH_PUBLIC_KEY`
- `S3_ENDPOINT`
- `S3_BUCKET`
- `S3_REGION`
- `S3_ACCESS_KEY`
- `S3_SECRET_KEY`
- `CIFS_ADDRESS`
- `CIFS_USERNAME`
- `CIFS_PASSWORD`
- `CIFS_HOST_PATH_BASE`

External OIDC provider selection:

- `TERRARIUM_INTEGRATION_IDP_PROVIDER=zitadel|logto` selects which external
  OIDC identity provider fixture the harness uses.
- When `TERRARIUM_INTEGRATION_IDP_PROVIDER` is unset, the harness uses Logto if
  the required Logto existing-tenant variables are complete; otherwise it falls
  back to ZITADEL.
- For ZITADEL, keep using the existing variables:
  - `ZITADEL_CLOUD_ISSUER`
  - `ZITADEL_CLOUD_PAT`
- For Logto, the harness targets an existing tenant. Set:
  - `LOGTO_TENANT_ENDPOINT`
  - `LOGTO_M2M_CLIENT_ID`
  - `LOGTO_M2M_CLIENT_SECRET`
  - `LOGTO_MANAGEMENT_API_RESOURCE` optionally overrides the Management API
    resource and defaults to `${LOGTO_TENANT_ENDPOINT}/api`.
- The Logto M2M application must have Logto Management API access with `all`
  permissions. Running a local Logto runtime is out of scope for this harness.

GitHub Actions release preflight sets `TERRARIUM_INTEGRATION_IDP_PROVIDER=logto`,
so repository secrets must include the three required `LOGTO_*` variables above.

Optional:

- `HCLOUD_IMAGE` selects `ubuntu-24.04` or `ubuntu-26.04`, defaulting to `ubuntu-24.04`. CI runs both host images.
- `HCLOUD_BINARY_TARGET` defaults to `x64`.
- `HCLOUD_VOLUME_SIZE_GB` defaults to `40`.
- `HCLOUD_SSH_USER` defaults to `root`.
- `HCLOUD_SSH_PRIVATE_KEY_FILE` and `HCLOUD_SSH_PUBLIC_KEY_FILE` can replace
  the inline SSH key variables.
- `TERRARIUM_INTEGRATION_IP_DNS_DOMAIN` defaults to `nip.io`. GitHub
  workflows read `vars.TERRARIUM_INTEGRATION_IP_DNS_DOMAIN` when it is set, so
  CI can move to another IP-encoded DNS provider if a shared domain hits ACME
  rate limits.
- `ZITADEL_CLOUD_ORG_ID` can be omitted when the PAT has enough scope without it.
- `TERRARIUM_INTEGRATION_SLUG` overrides the generated run slug.
- `TERRARIUM_INTEGRATION_OUTPUT_DIR` overrides the artifact directory.
- `KEEP_ON_FAILURE=true`, `REUSE_INFRA=true`, and `RELEASE_PREFLIGHT=true`
  mirror their CLI flags.

The CIFS fixture must be writable. The full suite writes a file through the host
mount and reads it from an LXD container.

## Output

Each run stores its private manifest, operation logs and browser screenshots locally in

```text
tests/integration/output/<run-slug>/
```

The resource manifest in that directory is also what `--cleanup-only` uses.
Successful runs clean resources automatically. Treat the entire run directory
as sensitive. CI uploads only `diagnostics/*.json` on failure for three days.
These files contain fixed probe names, elapsed time and exit status. A null
status indicates a transport exception. Host configuration, logs, databases,
key material, command arguments and screenshots are excluded. To inspect raw
installer logs, run locally with `--keep-on-failure` and connect directly to
the retained host. Run `--cleanup-only` with the same output directory afterward.

## Linux VM integration

Use `bun run integration:vm` for the native VM suite on an existing KVM-capable two-member lab. It supports direct SSH hosts and Incus VMs reached through an SSH host. See [VM integration setup and coverage](./vm/README.md).
