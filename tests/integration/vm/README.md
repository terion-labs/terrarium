# VM integration on existing hosts

Run this suite against two disposable, installed Terrarium members with working KVM, ZFS, OVN, Traefik and a shared S3 bucket. Both members need the build under test at `/usr/local/bin/terrariumctl`. The runner verifies the installed CLI, rather than importing command implementations.

```bash
bun run integration:vm --host root@node1 --peer root@node2 --members node1,node2
```

For an isolated Incus lab reached through another SSH host:

```bash
bun run integration:vm --host root@lab-host --incus-project vm-test --members node1,node2
```

The runner creates uniquely named Ubuntu 24.04 and 26.04 VMs and checks raw cloud-init, Ansible variables, Compose, the guest account and Python environment, HTTP/TCP/UDP through both members, directory sharing, full and incremental S3 exports, local and cross-host recovery with native snapshot history, independent guest identities, preserved provisioning, golden images, cold movement and backup provenance.

Results and host versions are written to `--output`, which defaults to `/tmp/terrarium-vm-integration`. Guests, the golden image and temporary input files are removed after success. `--keep-on-failure` preserves them for debugging. S3 objects and controller checkpoints remain under the run's unique instance names for inspection. Backup export scans all local workloads, as it does in production; use disposable hosts and a test bucket.

The separate real-infrastructure smoke/full suites cover installer reconciliation, external OIDC login and management dashboards. This runner does not provision hosts or identity providers and does not require a particular cloud provider. See [the implementation validation record](../../../plans/lxd-vm-validation.md) for the additional CIFS, Syncoid and failure checks used during development.

## Optional weekly lab check

The `VM lab` workflow is disabled unless the repository variable
`TERRARIUM_VM_LAB_ENABLED` is `true`. It runs from the default branch only,
manually or Mondays at 03:17 UTC. It exercises an already installed, pinned
Linux binary. It does not install a build or provision the lab.

Before enabling it, restrict a dedicated Linux runner group named
`terrarium-vm-lab` to this trusted workflow. Never assign lab access to
a runner that also executes untrusted pull requests. Configure SSH aliases with
pinned host keys and noninteractive access to two disposable members or their
Incus host. Create the `terrarium-vm-lab` environment with default-branch
deployment protection and any required reviewers. Set the following environment variables.

- `VM_LAB_HOST` and `VM_LAB_PEER` are the SSH destinations. For Incus set `VM_LAB_INCUS_PROJECT` instead of `VM_LAB_PEER`.
- `VM_LAB_MEMBERS` is the comma-separated pair of LXD server names in the same order.
- `VM_LAB_CLI_SHA256` is the lowercase SHA-256 of the trusted Linux `dist/terrariumctl` binary installed on both members.

The check confirms both member identities and digests before creating guests.
It refuses unknown SSH host keys and reports failed cleanup. Use a test-only
bucket with an expiration policy for the retained objects. Job output contains
check names and exit status. Private evidence stays in the runner temporary directory.
