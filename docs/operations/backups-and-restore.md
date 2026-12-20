# Backups and restore

Terrarium backs up containers and Linux VMs through local ZFS snapshots, S3 exports, and optional Syncoid replication. These capture disk state, not a VM's running memory. Applications must tolerate crash recovery or arrange their own quiescing/application backups.

## Local restore points

Sanoid retains four 15-minute snapshots, 24 hourly snapshots, 14 daily snapshots, and three monthly snapshots. A VM's metadata filesystem and block volume are sibling datasets. One recursive ZFS snapshot operation captures them in the same transaction; Terrarium skips incomplete or mismatched pairs.

List complete points first. An incomplete VM row explains whether a sibling is missing or the transactions differ. Exact suffixes or full IDs take precedence over fragments. Ambiguous fragments fail.

```bash
trm backup list --instance app
```

Try restoring a copy first. Allow space for a separate reconstruction and temporary stream staging. This step opens the interactive LXD recovery dialog.

```bash
trm backup restore --instance app --as-new app-recovered
```

Boot the copy, inspect its data and check your application's normal health endpoint.

```bash
lxc start app-recovered
lxc info app-recovered
```

Only replace live disks when ready for downtime. Choose the exact suffix printed in your list. Omitting `--at` selects the latest complete point.

```bash
trm backup restore --instance app --at autosnap_2026-10-02_08:00:00_hourly
```

Local recovery reconstructs the selected set into separate storage and verifies snapshot identities. In-place recovery then asks for confirmation, gracefully stops the guest, and replaces its disks. Previous disks remain in the reported staging dataset until you verify the result and remove them. Allow enough free space for reconstruction and the retained original. Current LXD configuration is retained for in-place recovery.

Cancelled and failed preflight checks clean unpromoted staging. Once a swap starts, inspect the reported paths before retrying. After a successful replacement, start and verify the restored guest, then inspect the previous disks with `trm backup retained`. Permanently remove a verified previous set with `trm backup retire --instance app --at EXACT_DATASET`. This requires the restored guest to be running locally and asks for confirmation. Failed promotions require manual review.

A restore-as-new leaves the source intact. Terrarium prepares recovery metadata, opens the native `lxd recover` dialog, and verifies that the selected instance was imported. Select the indicated pool and import the recovered instance. LXD's recovery dialog remains interactive.

Copies lose route labels, static NIC identities, proxies, and host-bound data disks. VM copies boot under an OVN deny-all policy while machine and SSH identities are replaced. Completed cloud-init provisioning is preserved. If identity preparation fails, the copy remains quarantined for inspection. Successful recovery leaves the guest stopped; start it with `lxc start NAME`.

Run a local restore on the cluster member that owns the source datasets. Terrarium discovers the physical ZFS root from LXD; the LXD pool label and ZFS pool name may differ.

## S3 export and recovery

Configure S3 during installation or with `trm set s3`. The hourly service exports complete snapshot sets. You can also run:

```bash
trm backup export
trm backup list
trm backup restore --source s3 --instance app --as-new app-recovered
```

New exports use version 3 manifests and unique stream generations. Version 2 remains readable. Each records instance type, architecture, installation/project/instance identity, parent manifest, and every component's snapshot GUID, compressed size, and SHA-256 checksum. Streams are uploaded before the manifest is published. A failed component leaves the last successful backup state unchanged. Recursive snapshot holds protect the transfer from Sanoid pruning. Frequent snapshots are excluded from S3 export to avoid using short-lived incremental parents.

A valid retained parent produces an incremental export. A pruned parent, missing ancestor stream or chain of 24 sets starts a new full baseline. Re-exporting an existing point reuses its published generation only when its snapshot GUIDs agree and its chain and object sizes validate. Conflicting GUIDs fail without replacing data. Use a new snapshot name for changed contents.

The S3 endpoint must honor [conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html). The exporter checks a small object under `probes/conditional-create` before uploading data. Run `trm reconfigure` to provision the required AWS CLI after upgrading. Upgrade every writer before resuming shared exports. Interrupted or competing uploads may leave unreferenced generation objects. Preserve all generations referenced by retained manifests, including ancestors. Avoid age-only expiration rules on these prefixes.

Deleting an instance and reusing its name creates a separate backup identity. When several identities share a name, use `--at` with the full backup ID printed by `backup list`.

Restore validates the complete parent chain, downloads and verifies each stream, and receives into staging before replacing any live disk. Missing parents, cycles, checksum failures, and incomplete VM sets are errors. Select older single-dataset container manifests explicitly with `trm backup restore --source s3-legacy --instance app --at EXACT_SUFFIX --as-new recovered`. Legacy records lack UUID provenance. The versioned S3 reader never falls back across identities.

The host needs temporary space for a compressed component during export/download and ZFS staging space for full streams and restore reconstruction. Full streams preserve native LXD snapshot history and child filesystems while removing dependencies on cached image origins. S3 service results are shown by `trm status`; inspect `journalctl -u terrarium-s3-backup.service` for failures. The existing instance stays available when reconstruction fails before the replacement step.

## Backup scheduling and freshness

Scheduled S3 and Syncoid jobs share an exclusive host lock with restores. Each timer waits up to three ten-minute intervals. Manual operations report a busy lock immediately. A run with eligible guests and zero usable points fails. Individual skipped guests are reported even when other transfers succeed.

Each destination records its latest attempt, verified restore point, snapshot time and verification time per guest UUID. A point more than two hours old is stale even when the most recent transfer check succeeded. Check Sanoid, space and the backup service journal for missing, failed or stale points. A changed destination starts a separate history.

## Syncoid replication

Configure a destination with `trm set syncoid`. The hourly service and manual command use the same complete-set controller:

```bash
trm backup replicate
```

Container replicas keep the existing `TARGET_DATASET/INSTANCE` layout. VM replicas use `TARGET_DATASET-virtual-machines/INSTANCE` and `INSTANCE.block`, avoiding collisions with historical container destinations. The controller excludes ingress helpers, holds complete source snapshots, sends existing snapshots without independently creating new ones, and verifies both destination GUIDs before reporting success.

A failed transfer may leave one newer component at the destination. Select a snapshot suffix that exists in both siblings with matching source transaction identity; do not treat one received component as a complete VM backup. Syncoid does not force-delete an unrelated destination history. Resolve a source-identity conflict by retaining the old replica and choosing a fresh destination.

Replica recovery requires both datasets, recovery metadata, and an LXD import before a VM can boot. Replication does not make an unregistered replica immediately runnable.

## Identity provider backups

The local identity provider remains a managed container and uses the same backup machinery:

```bash
trm idp status
trm idp backup
trm idp restore
```

This applies to the configured local provider, including ZITADEL and Logto. An external provider's data is backed up by its operator.
