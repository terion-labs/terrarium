#!/usr/bin/env bash
set -euo pipefail

# This is a GitHub-hosted VM fixture. Never accept a pool, path or device from a caller.
[[ ${GITHUB_ACTIONS:-} == true && ${HOST_KIND:-} == github-hosted && ${RUNNER_OS:-} == Linux ]] || {
  echo "This test runs only in the hosted Linux recovery workflow." >&2
  exit 1
}
work=$(mktemp -d "${RUNNER_TEMP:?}/terrarium-recovery.XXXXXXXX")
pool="trmci$(tr -d '-' </proc/sys/kernel/random/uuid)"
[[ $pool =~ ^trmci[0-9a-f]{32}$ ]]
mkdir "$work"/{bin,store,state,restore}
install -m 0755 tests/integration/recovery/fixture.py "$work/bin/aws"
install -m 0755 tests/integration/recovery/fixture.py "$work/bin/lxc"
truncate -s 512M "$work/vdev"
sudo zpool create -o cachefile=none -O mountpoint=none "$pool" "$work/vdev"
guid=$(sudo zpool get -H -o value guid "$pool")

cleanup() {
  # Fail closed if any other pool has appeared under this name.
  if [[ $(sudo zpool get -H -o value guid "$pool") != "$guid" ]] ||
      ! sudo zpool status -P "$pool" | awk -v file="$work/vdev" '$1 == file {found=1} END {exit !found}'; then
    echo "Unexpected test pool identity. Refusing cleanup." >&2
    exit 1
  fi
  sudo zpool destroy "$pool"
}
trap cleanup EXIT

# No inherited credentials, user config, or real LXD/AWS binaries.
sudo env -i PATH="$work/bin:/usr/sbin:/usr/bin:/sbin:/bin" HOME="$work" \
  TERRARIUM_LXC_BIN="$work/bin/lxc" TERRARIUM_STATE_DIR="$work/state" \
  TRM_RECOVERY_RUNNER="$HOST_KIND" TRM_RECOVERY_POOL="$pool" TRM_RECOVERY_GUID="$guid" TRM_RECOVERY_WORK="$work" \
  "$(command -v bun)" run tests/integration/recovery/roundtrip.ts
