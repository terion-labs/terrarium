# Temporary workloads and previews

## Launch with a deadline

Use a lease when an instance should stop automatically. Give each owner a stable identifier. The owner label helps prevent mistakes. It does not grant or restrict LXD access.

```bash
trm launch ubuntu:24.04 ci-42 --owner team-ci --purpose "Build 42" \
  --ttl 2h --cpu 2 --memory 4GiB --disk 20GiB --wait
trm workload renew ci-42 --owner team-ci --ttl 4h
```

Durations use minutes, hours or days, from `1m` through `365d`. Renewal extends the deadline from the current time. It leaves a stopped guest stopped. Each member's `terrarium-workload-expiry.timer` checks after boot and every minute. It stops expired guests on that member and retains their disks, mounts and snapshots. Leased guests have autostart disabled. An offline member or an unavailable LXD daemon delays enforcement.

```bash
lxc config get ci-42 user.terrarium.expires_at
systemctl status terrarium-workload-expiry.timer
journalctl -u terrarium-workload-expiry.service
trm workload expire
```

The last command applies all due stops on this member immediately.

## Isolation and private forks

The default `--egress inherit` uses the profile network. For an offline guest, specify `--egress none`. Terrarium masks all NICs and checks the resulting devices before starting the guest. An offline workload has no inbound network either. Use a prebuilt image or offline cloud-init, since package downloads, Git provisioning and proxy publication need network access. A host administrator can change the network later.

To explore an existing LXD snapshot without publishing a second copy of the workload, use a private fork.

```bash
trm workload fork ci-42/before-change ci-investigation --owner team-ci --ttl 30m
lxc config get ci-investigation user.terrarium.parent
lxc config show ci-investigation --expanded
```

The copy stays stopped. Terrarium strips routes, masks host devices and disconnects its network. If preparation fails, keep it stopped and inspect its devices. The snapshot still contains guest data, credentials and machine identities. Rotate copied credentials and machine identities before reconnecting any network.

## Launch failures and readiness

For staged launches, creation, cloud-init configuration and first start are separate steps. After a configuration or start failure, inspect `lxc info NAME`. If the guest is stopped, rerun the same command with the printed `--resume ID`. Terrarium verifies the operation marker and fingerprints the launch inputs, including the rendered user data. Changing those inputs requires a separate deployment.

With `--wait`, Terrarium checks the guest agent, cloud-init and each configured HTTP backend, then probes its published URL. The guest must have `curl` installed. An authentication redirect confirms the gateway responds. Test the signed-in flow separately. Check TCP, UDP and wildcard services with a protocol client or a concrete hostname. Readiness timeouts retain the guest for diagnosis.

## Pin a Compose preview

Use a reviewed workload file from a trusted source. Replace the repository, commit, route and health path with your own values. Quote resource strings.

```yaml
version: 1
image: ubuntu:24.04
repository: https://github.com/your-org/web.git
revision: 0123456789abcdef0123456789abcdef01234567
compose: deploy/compose.yml
profile: terrarium
cpu: "2"
memory: 4GiB
disk: 20GiB
ttl: 6h
route: https://pr-42.preview.example.org:8080@auth:reviewers
health: /health
backup: inherit
```

Choose the `terrarium` container profile or the `vm` profile on a compatible member. The application must serve the health path on the configured backend port. The preview gets a new guest and root disk. Its public route is requested only after cloud-init and the backend health check succeed. The proxy timer applies the route. A readiness failure after publication can leave that route active.

`backup: inherit` uses the host backup schedule. Set `backup: require-offsite` to refuse creation unless S3 or replication is enabled. The setting checks configuration only. Confirm a recovery point separately if needed. Any preview data or credentials captured in a backup remain subject to host retention.

```bash
trm preview plan pr-42 --owner team-ci --file /etc/terrarium/previews/42.yml
trm preview create pr-42 --owner team-ci --file /etc/terrarium/previews/42.yml --timeout 600
```

For application variables, supply `--vars /root/preview-42.env` separately. Use a root-readable file with preview-only credentials. Rendered cloud-init is accessible to guest root and LXD administrators. Never give production credentials to a preview.

## Cleanup from CI

Use an approved deployment job on a trusted runner. Keep the workload file and this script on the host, outside pull-request checkouts. Pass the reviewed commit ID as a protected job variable. Do not run scripts from a fork on the host or provide untrusted jobs with host or LXD credentials.

This example uses two protected jobs. The create job records the deployment ID as a restricted artifact. The cleanup job receives that same artifact and the original commit, so delayed cleanup cannot delete a newer deployment using the same name.

```bash
# Create job, after review
set -eu
: "${REVIEWED_SHA:?Approved Git commit required}"
trm preview create pr-42 --owner team-ci --file /etc/terrarium/previews/42.yml \
  --revision "$REVIEWED_SHA" --timeout 600
lxc --project default config get pr-42 user.terrarium.preview > preview-id
```

```bash
# Cleanup job, after the review is closed
set -eu
trm preview remove pr-42 --owner team-ci --id "$(cat preview-id)" \
  --revision "${REVIEWED_SHA:?Original commit required}" --yes
```

Removal checks ownership, deployment ID and revision before stopping, then checks again before deleting the local root disk. It refuses attached persistent devices and LXD snapshots. If the creation job failed, inspect the guest and the preview ID printed during creation before deciding whether to remove it. Expiry alone never deletes a guest.
