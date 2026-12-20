# Hosted ZFS recovery smoke

The **Native backup recovery smoke** workflow runs on pull requests and manual dispatch. Use the workflow's **Run workflow** action to rerun it on a branch. The runner script is confined to disposable GitHub-hosted Linux VMs.

Each run creates a fresh ZFS pool backed by one temporary sparse file, plus a metadata filesystem and a ZVOL with device publishing disabled. With `listsnapshots=on`, the production export and reconstruction code exercises kernel lock contention, ZFS holds, paired transaction IDs, send/receive, compression, checksum verification and cleanup. After exporting A, B and C the test prunes C locally, creates an incomplete pair and exports again. It checks B and C against the original manifests, reconstructs both, compares filesystem bytes and tests same-length stream corruption. Cleanup verifies the generated pool GUID and backing file before destroying the pool.

LXD inventory and the AWS CLI are local fixtures. No provider account or cloud secrets are needed. The smoke does not cover network transport, vendor-specific S3 conditional behavior, an LXD import or a guest boot. Those need the separate deployment suite.
