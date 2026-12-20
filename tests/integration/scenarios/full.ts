import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IntegrationContext } from "../context";
import { waitForHttpStatusResolved } from "../assertions/http";
import { expectRemoteContains } from "../assertions/host";
import type { SshHost } from "../remote/ssh";
import type { ManagedHost } from "../types";
import {
  assertInstalledHost,
  captureFailureArtifacts,
  createHttpFixtureContainer,
  expectedRouteAuthRedirectUris,
  installTerrarium,
  runDetachedRemoteCommand,
  verifyLxdApi,
  preparePartitionTarget,
  provisionHost,
  uploadSecretFile,
  verifyManagementSurfaces
} from "./common";

function shellArg(value: string): string {
  return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

function joinRemotePath(...segments: string[]): string {
  const joined = segments
    .map((segment) => segment.replace(/^\/+|\/+$/g, ""))
    .filter(Boolean)
    .join("/");
  return `/${joined}`;
}

async function verifyClusterLxd(host: ManagedHost, context: IntegrationContext, caCert?: string): Promise<void> {
  await waitForHttpStatusResolved(`https://${host.domains.lxd}/ui/`, [200, 302], { timeoutMs: 300000, resolveIp: host.server.ipv4, caCert });
  await verifyLxdApi(host, context, caCert);
}

// The shared management name encodes only the seed IP, so HTTP-01 cannot
// issue a second certificate on the joiner. Scope trust to its two HTTPS probes.
export async function withJoinerCertificate(
  ssh: Pick<SshHost, "exec">, hostname: string, probe: (certificate: string) => Promise<void>
): Promise<void> {
  if (!/^[a-z0-9.-]+$/i.test(hostname)) throw new Error("Invalid LXD fixture hostname");
  const name = "test-joiner-" + randomUUID();
  const remote = "/etc/traefik/" + name;
  const dynamic = "/etc/traefik/dynamic/" + name + ".yml";
  const local = mkdtempSync(join(tmpdir(), name + "-"));
  try {
    const cert = await ssh.exec(`set -euo pipefail
umask 077
mkdir -m 700 ${remote}
cd ${remote}
openssl req -x509 -nodes -newkey rsa:2048 -sha256 -days 1 -subj /CN=terrarium-joiner \\
  -addext 'subjectAltName=DNS:${hostname}' -addext 'basicConstraints=critical,CA:FALSE' \\
  -addext 'extendedKeyUsage=serverAuth' -keyout tls.key -out tls.crt
cat > fixture.yml <<'EOF'
tls:
  certificates:
    - certFile: ${remote}/tls.crt
      keyFile: ${remote}/tls.key
EOF
chmod 600 tls.crt tls.key fixture.yml
mv fixture.yml ${dynamic}
cat tls.crt`);
    if (!/^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----\n?$/.test(cert)) {
      throw new Error("Expected only the public LXD fixture certificate");
    }
    const certificate = join(local, "joiner.crt");
    writeFileSync(certificate, cert, { mode: 0o600, flag: "wx" });
    await probe(certificate);
  } finally {
    rmSync(local, { recursive: true, force: true });
    await ssh.exec(`rm -f -- ${dynamic} && rm -rf -- ${remote}`);
  }
}

async function waitForClusterMembers(host: ReturnType<IntegrationContext["ssh"]>, members: string[]): Promise<void> {
  const script = `
set -euo pipefail
timeout 300s bash -lc ${shellArg(
    `until lxc cluster list --format json | jq -r '.[].server_name' | grep -Fx ${shellArg(members[0])} >/dev/null; do sleep 2; done`
  )}
${members
  .slice(1)
  .map(
    (member) =>
      `timeout 300s bash -lc ${shellArg(`until lxc cluster list --format json | jq -r '.[].server_name' | grep -Fx ${shellArg(member)} >/dev/null; do sleep 2; done`)}`
  )
  .join("\n")}
`.trim();
  await host.exec(`bash -lc ${shellArg(script)}`);
}

export async function verifyClusterOvnWorkloads(
  host: Pick<SshHost, "exec" | "execAllowFailure">,
  peer: Pick<SshHost, "exec">,
  firstMember: string,
  secondMember: string,
  slug: string
): Promise<void> {
  const readMtu = "cat /sys/class/net/terrarium-wg0/mtu";
  const [bridge, local, remote] = (await Promise.all([
    host.exec("lxc network get terrarium-ovn bridge.mtu"),
    host.exec(readMtu),
    peer.exec(readMtu)
  ])).map(Number);
  if (![bridge, local, remote].every(Number.isSafeInteger) || bridge < 1280 || bridge + 58 > Math.min(local, remote)) {
    throw new Error(`OVN MTU ${bridge} cannot safely carry full-size packets over WireGuard MTUs ${local} and ${remote}`);
  }
  // The IPv4 and ICMP headers consume 28 bytes of the guest MTU.
  const payload = bridge - 28;
  const firstInstance = `cluster-a-${slug}`;
  const secondInstance = `cluster-b-${slug}`;
  const script = `
set -euo pipefail

wait_running() {
  local instance="$1"
  local deadline=$((SECONDS + 300))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if lxc info "$instance" | grep -F 'Status: RUNNING' >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

instance_ip() {
  local instance="$1"
  local deadline=$((SECONDS + 300))
  local ip=""
  while [ "$SECONDS" -lt "$deadline" ]; do
    ip="$(lxc query "/1.0/instances/$instance/state" | jq -er '(.network // {} | to_entries[] | .value.addresses[]? | select(.family == "inet" and .scope == "global") | .address)' | head -n1 || true)"
    if [ -n "$ip" ]; then
      printf '%s\\n' "$ip"
      return 0
    fi
    sleep 2
  done
  return 1
}

lxc delete ${shellArg(firstInstance)} --force >/dev/null 2>&1 || true
lxc delete ${shellArg(secondInstance)} --force >/dev/null 2>&1 || true

lxc launch ubuntu:24.04 ${shellArg(firstInstance)} --target ${shellArg(firstMember)}
lxc launch ubuntu:24.04 ${shellArg(secondInstance)} --target ${shellArg(secondMember)}
wait_running ${shellArg(firstInstance)}
wait_running ${shellArg(secondInstance)}

first_ip="$(instance_ip ${shellArg(firstInstance)})"
second_ip="$(instance_ip ${shellArg(secondInstance)})"
test -n "$first_ip"
test -n "$second_ip"

probe() {
  local instance="$1" destination="$2"
  if ! lxc exec "$instance" -- ping -V 2>&1 | grep -qi iputils; then
    # Minimal cloud images may lack iputils. Let cloud-init release the package lock.
    timeout 300s lxc exec "$instance" -- cloud-init status --wait
    timeout 120s lxc exec "$instance" -- apt-get -o Acquire::Retries=3 update
    timeout 120s lxc exec "$instance" -- apt-get -o Acquire::Retries=3 install -y iputils-ping
  fi
  lxc exec "$instance" -- ping -4 -c 3 -W 5 "$destination"
  lxc exec "$instance" -- ping -4 -c 3 -W 5 -M do -s ${payload} "$destination"
}

probe ${shellArg(firstInstance)} "$second_ip"
probe ${shellArg(secondInstance)} "$first_ip"
lxc list
`.trim();

  try {
    await host.exec(`bash -lc ${shellArg(script)}`, { timeoutMs: 15 * 60 * 1000 });
  } finally {
    await host.execAllowFailure(`lxc delete ${shellArg(firstInstance)} --force`, { timeoutMs: 120000 });
    await host.execAllowFailure(`lxc delete ${shellArg(secondInstance)} --force`, { timeoutMs: 120000 });
  }
}

async function verifyClusterRemoveWithMove(
  host: ReturnType<IntegrationContext["ssh"]>,
  remainingMember: string,
  removedMember: string,
  slug: string
): Promise<void> {
  const instance = `cluster-remove-${slug}`;
  const script = `
set -euo pipefail

wait_running() {
  local instance="$1"
  local deadline=$((SECONDS + 300))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if lxc info "$instance" | grep -F 'Status: RUNNING' >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

lxc delete ${shellArg(instance)} --force >/dev/null 2>&1 || true
lxc launch ubuntu:24.04 ${shellArg(instance)} --target ${shellArg(removedMember)}
wait_running ${shellArg(instance)}

terrariumctl cluster remove ${shellArg(removedMember)} --move --yes
timeout 300s bash -lc ${shellArg(`until ! lxc cluster list --format json | jq -r '.[].server_name' | grep -Fx ${shellArg(removedMember)} >/dev/null; do sleep 2; done`)}
test "$(lxc query ${shellArg(`/1.0/instances/${instance}`)} | jq -r '.location')" = ${shellArg(remainingMember)}
wait_running ${shellArg(instance)}
`.trim();

  try {
    await host.exec(`bash -lc ${shellArg(script)}`, { timeoutMs: 20 * 60 * 1000 });
  } finally {
    await host.execAllowFailure(`lxc delete ${shellArg(instance)} --force`, { timeoutMs: 120000 });
  }
}

async function verifyClusterWorkloadOperations(
  host: ReturnType<IntegrationContext["ssh"]>,
  firstMember: string,
  secondMember: string,
  slug: string
): Promise<void> {
  const moveInstance = `cluster-move-${slug}`;
  const evacuateInstance = `cluster-evacuate-${slug}`;
  const restoreProbeInstance = `cluster-restore-${slug}`;
  const script = `
set -euo pipefail

wait_running() {
  local instance="$1"
  local deadline=$((SECONDS + 300))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if lxc info "$instance" | grep -F 'Status: RUNNING' >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

wait_location() {
  local instance="$1"
  local member="$2"
  local deadline=$((SECONDS + 300))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if [ "$(lxc query "/1.0/instances/$instance" | jq -r '.location')" = "$member" ]; then
      return 0
    fi
    sleep 2
  done
  return 1
}

lxc delete ${shellArg(moveInstance)} --force >/dev/null 2>&1 || true
lxc delete ${shellArg(evacuateInstance)} --force >/dev/null 2>&1 || true
lxc delete ${shellArg(restoreProbeInstance)} --force >/dev/null 2>&1 || true

lxc launch ubuntu:24.04 ${shellArg(moveInstance)} --target ${shellArg(firstMember)}
wait_running ${shellArg(moveInstance)}
terrariumctl cluster move ${shellArg(moveInstance)} ${shellArg(secondMember)}
wait_location ${shellArg(moveInstance)} ${shellArg(secondMember)}
wait_running ${shellArg(moveInstance)}
terrariumctl cluster move ${shellArg(moveInstance)} ${shellArg(firstMember)}
wait_location ${shellArg(moveInstance)} ${shellArg(firstMember)}
wait_running ${shellArg(moveInstance)}

lxc launch ubuntu:24.04 ${shellArg(evacuateInstance)} --target ${shellArg(secondMember)}
wait_running ${shellArg(evacuateInstance)}
terrariumctl cluster evacuate ${shellArg(secondMember)} --yes
wait_location ${shellArg(evacuateInstance)} ${shellArg(firstMember)}
wait_running ${shellArg(evacuateInstance)}

terrariumctl cluster restore ${shellArg(secondMember)} --yes
lxc launch ubuntu:24.04 ${shellArg(restoreProbeInstance)} --target ${shellArg(secondMember)}
wait_running ${shellArg(restoreProbeInstance)}
wait_location ${shellArg(restoreProbeInstance)} ${shellArg(secondMember)}
`.trim();

  try {
    await host.exec(`bash -lc ${shellArg(script)}`, { timeoutMs: 30 * 60 * 1000 });
  } finally {
    await host.execAllowFailure(`lxc delete ${shellArg(moveInstance)} --force`, { timeoutMs: 120000 });
    await host.execAllowFailure(`lxc delete ${shellArg(evacuateInstance)} --force`, { timeoutMs: 120000 });
    await host.execAllowFailure(`lxc delete ${shellArg(restoreProbeInstance)} --force`, { timeoutMs: 120000 });
  }
}

async function verifyTerrariumCluster(context: IntegrationContext, sshKeyId: number): Promise<void> {
  const seed = await provisionHost(context, { label: "cluster-seed", withVolume: false }, sshKeyId);
  const joiner = await provisionHost(context, { label: "cluster-join", withVolume: false }, sshKeyId);
  const seedSsh = context.ssh(seed);
  const joinSsh = context.ssh(joiner);
  const seedMember = "cluster-seed";
  const joinMember = "cluster-join";

  try {
    await context.publicDns.waitForHosts(
      [seed.domains.manage, seed.domains.proxy, seed.domains.lxd, seed.domains.auth],
      seed.server.ipv4
    );
    await context.publicDns.waitForHosts(
      [joiner.domains.manage, joiner.domains.proxy, joiner.domains.lxd, joiner.domains.auth],
      joiner.server.ipv4
    );

    const fixture = await context.provisionExternalOidcFixture(
      `${context.config.slug}-cluster`,
      seed.domains,
      "terrarium-admins",
      [],
      [joiner.domains]
    );

    await installTerrarium(context, seed, {
      idpMode: "oidc",
      storageMode: "file",
      storageSize: "32G",
      oidcIssuer: context.externalOidcIssuer,
      oidcClientId: fixture.clientId,
      oidcClientSecret: fixture.clientSecret,
      lxdOidcClientId: fixture.lxdClientId,
      lxdOidcClientSecret: fixture.lxdClientSecret,
      adminGroup: fixture.adminGroup
    });
    await installTerrarium(context, joiner, { idpMode: "joiner", storageMode: "file", storageSize: "32G" });
    const beforeJoin = await joinSsh.exec("trm storage verify");
    await assertInstalledHost(seedSsh);

    await runDetachedRemoteCommand(
      seedSsh, "cluster-init",
      `terrariumctl cluster init --member ${shellArg(seedMember)} --address ${shellArg(seed.server.ipv4)}`,
      30 * 60 * 1000
    );
    await waitForClusterMembers(seedSsh, [seedMember]);
    await verifyClusterLxd(seed, context);

    const inviteOutput = await seedSsh.exec(`terrariumctl cluster invite ${shellArg(joinMember)} ${shellArg(joiner.server.ipv4)}`, {
      timeoutMs: 120000
    });
    const joinCommand = inviteOutput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.startsWith("terrariumctl cluster join "));
    if (!joinCommand || !/^terrariumctl cluster join --token '[a-zA-Z0-9+/=]+' --wireguard '[a-zA-Z0-9_-]+'$/.test(joinCommand)) {
      throw new Error("cluster invite did not print a join command");
    }

    await runDetachedRemoteCommand(joinSsh, "cluster-join", `${joinCommand} --yes`, 45 * 60 * 1000);

    await waitForClusterMembers(seedSsh, [seedMember, joinMember]);
    await waitForClusterMembers(joinSsh, [seedMember, joinMember]);
    await assertInstalledHost(joinSsh);
    if (await joinSsh.exec("trm storage verify --lxd") !== beforeJoin) throw new Error("Cluster join changed the member's pool identity");
    await withJoinerCertificate(joinSsh, seed.domains.lxd, certificate =>
      verifyClusterLxd({ ...joiner, domains: seed.domains }, context, certificate)
    );
    await runDetachedRemoteCommand(seedSsh, "cluster-ovn", "terrariumctl cluster ovn configure", 30 * 60 * 1000);
    await expectRemoteContains(seedSsh, "terrariumctl cluster status", "terrarium-ovn");
    await expectRemoteContains(joinSsh, "terrariumctl cluster status", "terrarium-ovn");
    await expectRemoteContains(
      joinSsh,
      "terrariumctl config export >/dev/null && grep -F 'terrarium_cluster_enabled: true' /etc/terrarium/config.yaml; rc=$?; rm -f /etc/terrarium/config.yaml; exit $rc",
      "terrarium_cluster_enabled: true"
    );
    await verifyClusterLxd(seed, context);
    await verifyClusterOvnWorkloads(seedSsh, joinSsh, seedMember, joinMember, context.config.slug);
    await verifyClusterWorkloadOperations(seedSsh, seedMember, joinMember, context.config.slug);
    await verifyClusterRemoveWithMove(seedSsh, seedMember, joinMember, context.config.slug);
  } catch (error) {
    await captureFailureArtifacts(context, [seed, joiner]);
    throw error;
  }
}

async function verifySharedCifsStorage(context: IntegrationContext, fileSsh: ReturnType<IntegrationContext["ssh"]>): Promise<void> {
  const sharedHostPath = `/srv/shared/${context.config.slug}`;
  const sharedRelativePath = context.cifs.runPath(context.config.slug);
  const sharedRunPath = sharedRelativePath ? joinRemotePath(sharedHostPath, sharedRelativePath) : sharedHostPath;
  const sharedContainerPath = sharedRelativePath ? joinRemotePath("/mnt/shared", sharedRelativePath) : "/mnt/shared";
  const sharedNoteName = `terrarium-${context.config.slug}-note.txt`;
  const sharedContainer = `shared-${context.config.slug}`;
  const cifsSecretPath = "/root/terrarium-full-cifs-secret";

  let verified = false;
  await uploadSecretFile(fileSsh, cifsSecretPath, context.config.cifsPassword);
  try {
    await fileSsh.exec(`lxc launch ubuntu:24.04 ${shellArg(sharedContainer)}`);
    await fileSsh.exec(
      `trap "rm -f ${shellArg(cifsSecretPath)}" EXIT && terrariumctl mount add cifs ${shellArg(sharedHostPath)} ${shellArg(context.config.cifsAddress)} ${shellArg(
        context.config.cifsUsername
      )} --password-file ${shellArg(cifsSecretPath)} --container ${shellArg(sharedContainer)} --container-path /mnt/shared`
    );
    await fileSsh.exec("terrariumctl mount list");
    if (sharedRelativePath) {
      await fileSsh.exec(`mkdir -p ${shellArg(sharedRunPath)}`);
    }

    const writeResult = await fileSsh.execAllowFailure(`echo shared > ${shellArg(`${sharedRunPath}/${sharedNoteName}`)}`);
    if (writeResult.exitCode !== 0) {
      const reason = writeResult.stderr.trim() || writeResult.stdout.trim() || `exit ${writeResult.exitCode}`;
      throw new Error(
        `configured CIFS fixture is not writable at ${sharedRunPath}: ${reason}. Set CIFS_ADDRESS/CIFS_HOST_PATH_BASE to a writable SMB path or fix the SMB account permissions.`
      );
    }

    await expectRemoteContains(fileSsh, `lxc exec ${sharedContainer} -- cat ${shellArg(`${sharedContainerPath}/${sharedNoteName}`)}`, "shared");
    verified = true;
  } finally {
    const cleanup = [
      `rm -f -- ${shellArg(`${sharedRunPath}/${sharedNoteName}`)}`,
      ...(sharedRelativePath ? [`rmdir -- ${shellArg(sharedRunPath)}`] : []),
      `lxc delete ${sharedContainer} --force`,
      `printf 'y\\n' | terrariumctl mount remove ${shellArg(sharedHostPath)}`,
      `rm -f ${shellArg(cifsSecretPath)}`,
      `! findmnt --mountpoint ${shellArg(sharedHostPath)} >/dev/null`
    ];
    let failed = false;
    for (const operation of cleanup) {
      const result = await fileSsh.execAllowFailure(operation).catch(() => undefined);
      if (result?.exitCode !== 0) failed = true;
    }
    if (verified && failed) throw new Error("CIFS cleanup or unmount check failed");
  }
}

async function restoreAsNewAndWait(
  host: ReturnType<IntegrationContext["ssh"]>,
  sourceInstance: string,
  restoredInstance: string,
  snapshotName: string
): Promise<void> {
  const expectScript = `
set timeout 180
spawn terrariumctl backup restore --instance ${sourceInstance} --at ${snapshotName} --as-new ${restoredInstance}
expect {
  -re {Would you like to continue with scanning[^\\r\\n]*} {
    send "yes\\r"
    exp_continue
  }
  -re {Would you like those to be recovered[^\\r\\n]*} {
    send "yes\\r"
    exp_continue
  }
  -re {Would you like.*recover[^\\r\\n]*} {
    send "yes\\r"
    exp_continue
  }
  -re {Please create those missing entries and then hit ENTER[^\\r\\n]*} {
    puts stderr "lxd recover requires missing LXD entities before import can continue"
    exit 2
  }
  timeout {
    puts stderr "timed out driving restore-as-new recovery"
    exit 124
  }
  eof {}
}
set waitResult [wait]
exit [lindex $waitResult 3]
`.trim();

  await host.exec(`expect -c ${shellArg(expectScript)}`);
  await host.exec(`timeout 60s bash -lc ${shellArg(`until lxc info ${restoredInstance} >/dev/null 2>&1; do sleep 2; done`)}`);
}

async function startLxdInstanceAndWait(host: ReturnType<IntegrationContext["ssh"]>, instance: string): Promise<void> {
  const script = `
set -euo pipefail
status="$(lxc info ${shellArg(instance)} | awk -F': ' '/^Status:/ {print $2; exit}')"
if [ "$status" != "RUNNING" ]; then
  lxc start ${shellArg(instance)}
fi
timeout 60s bash -lc ${shellArg(
    `until [ "$(lxc info ${shellArg(instance)} | awk -F': ' '/^Status:/ {print $2; exit}')" = RUNNING ]; do sleep 2; done`
  )}
`.trim();
  await host.exec(`bash -lc ${shellArg(script)}`);
}

async function prepareFileHost(context: IntegrationContext, fileHost: ManagedHost) {
  const fileSsh = context.ssh(fileHost);
  const rootDomain = context.publicDns.rootDomain(fileHost.server.ipv4);
  const prefix = context.fixtureRolePrefix(context.config.slug + "-full");
  const composeRouteLabels = [`https://compose-${context.config.slug}.${rootDomain}@auth:${prefix}agents,${prefix}admins`];
  const routeCallbackUris = expectedRouteAuthRedirectUris(composeRouteLabels);
  const externalFixture = await context.provisionExternalOidcFixture(
    `${context.config.slug}-full`,
    fileHost.domains,
    "terrarium-admins",
    routeCallbackUris
  );

  await context.publicDns.waitForHosts(
    [fileHost.domains.manage, fileHost.domains.proxy, fileHost.domains.lxd, fileHost.domains.auth],
    fileHost.server.ipv4
  );

  await installTerrarium(context, fileHost, {
    idpMode: "oidc",
    storageMode: "file",
    storageSize: "32G",
    oidcIssuer: context.externalOidcIssuer,
    oidcClientId: externalFixture.clientId,
    oidcClientSecret: externalFixture.clientSecret,
    lxdOidcClientId: externalFixture.lxdClientId,
    lxdOidcClientSecret: externalFixture.lxdClientSecret,
    adminGroup: externalFixture.adminGroup
  });

  await verifySharedCifsStorage(context, fileSsh);

  return { externalFixture, composeRouteLabels };
}

async function installPartitionHost(context: IntegrationContext, partitionHost: ManagedHost) {
  const partitionSsh = context.ssh(partitionHost);
  await context.publicDns.waitForHosts(
    [partitionHost.domains.manage, partitionHost.domains.proxy, partitionHost.domains.lxd, partitionHost.domains.auth],
    partitionHost.server.ipv4
  );

  if (!partitionHost.volume?.linuxDevice) throw new Error("Missing attached test volume");
  await preparePartitionTarget(partitionSsh, partitionHost.volume.linuxDevice);
  await installTerrarium(context, partitionHost, {
    idpMode: "local",
    storageMode: "partition",
    storageSource: partitionHost.volume.linuxDevice,
    storageSize: "32G"
  });
}

export async function verifyRejectedCredentials(
  ssh: Pick<ReturnType<IntegrationContext["ssh"]>, "exec" | "execAllowFailure">,
  provider: "S3" | "OIDC",
  command: string
): Promise<void> {
  const fingerprint = "set -e; terrariumctl config export >/dev/null; trap 'rm -f /etc/terrarium/config.yaml' EXIT; sha256sum /etc/terrarium/config.yaml";
  const before = await ssh.exec(fingerprint);
  const { exitCode, stdout, stderr } = await ssh.execAllowFailure(command);
  const rejection = provider === "S3"
    ? /InvalidAccessKeyId|SignatureDoesNotMatch|AccessDenied|Forbidden|\(403\)/i
    : /invalid_client|client authentication failed|invalid client|client secret|unauthorized client|OIDC token probe failed with HTTP (401|403)/i;
  if (exitCode !== 1 || !rejection.test(`${stdout}\n${stderr}`)) {
    throw new Error(`expected an explicit ${provider} credential rejection, received exit ${exitCode}`);
  }
  if (!before.trim() || before !== await ssh.exec(fingerprint)) {
    throw new Error(`${provider} credential rejection changed the saved configuration`);
  }
}

async function verifyFileHost(
  context: IntegrationContext,
  fileHost: ManagedHost,
  { externalFixture, composeRouteLabels }: Awaited<ReturnType<typeof prepareFileHost>>
) {
  const fileSsh = context.ssh(fileHost);
  await context.publicDns.waitForHosts(
    [fileHost.domains.manage, fileHost.domains.proxy, fileHost.domains.lxd, fileHost.domains.auth],
    fileHost.server.ipv4
  );

  await createHttpFixtureContainer(
    fileSsh,
    `compose-${context.config.slug}`,
    composeRouteLabels,
    "compose-ok"
  );

  const composeInstance = `compose-${context.config.slug}`;
  const restoredComposeInstance = `${composeInstance}-restored`;
  const restoreSnapshotName = `full-as-new-${Date.now()}`;
  await fileSsh.exec(`zfs snapshot -r ${shellArg(`terrarium/containers/${composeInstance}@${restoreSnapshotName}`)}`);
  await fileSsh.exec("apt-get update && apt-get install -y expect");
  await restoreAsNewAndWait(fileSsh, composeInstance, restoredComposeInstance, restoreSnapshotName);
  await startLxdInstanceAndWait(fileSsh, restoredComposeInstance);
  await expectRemoteContains(fileSsh, `lxc exec ${shellArg(restoredComposeInstance)} -- cat /srv/www/index.html`, "compose-ok");

  context.trackS3Writes();
  const s3SecretPath = "/root/terrarium-full-s3-secret";
  await uploadSecretFile(fileSsh, s3SecretPath, context.config.s3SecretKey);
  await fileSsh.exec(
    `trap "rm -f ${shellArg(s3SecretPath)}" EXIT && terrariumctl set s3 --enable --s3-endpoint ${shellArg(context.config.s3Endpoint)} --s3-bucket ${shellArg(
      context.config.s3Bucket
    )} --s3-region ${shellArg(context.config.s3Region)} --s3-prefix ${shellArg(
      `terrarium/${context.config.slug}/full`
    )} --s3-access-key ${shellArg(context.config.s3AccessKey)} --s3-secret-key-file ${shellArg(s3SecretPath)}`
  );
  await verifyRejectedCredentials(fileSsh, "S3",
    "terrariumctl set s3 --enable --s3-access-key bad --s3-secret-key bad"
  );
  await fileSsh.exec("terrariumctl set s3 --enable");
  await verifyRejectedCredentials(fileSsh, "OIDC",
    `terrariumctl set idp oidc --provider ${shellArg(context.config.idpProvider)} --oidc ${shellArg(context.externalOidcIssuer)} --oidc-client ${shellArg(externalFixture.clientId)} --oidc-secret bad --admin-group ${shellArg(externalFixture.adminGroup)}`
  );
  await verifyManagementSurfaces(context, fileHost, externalFixture.adminUser);
}

/** Only start the cluster after both storage hosts have been released. */
export async function runFullSuite(context: IntegrationContext, phases = {
  provisionHost, prepareFileHost, installPartitionHost, verifyFileHost, verifyTerrariumCluster
}): Promise<void> {
  const key = await context.registerHetznerKey(`terrarium-full-${context.config.slug}`);
  const file = await phases.provisionHost(context, { label: "full-file", withVolume: false }, key);
  const active = [file];
  try {
    const fixture = await phases.prepareFileHost(context, file);
    const partition = await phases.provisionHost(context, { label: "full-partition", withVolume: true }, key);
    active.push(partition);
    await phases.installPartitionHost(context, partition);
    await phases.verifyFileHost(context, file, fixture);
    while (active.length) {
      await context.releaseHetznerHost(active[0]!);
      active.shift();
    }
  } catch (error) {
    await captureFailureArtifacts(context, active);
    throw error;
  }
  await phases.verifyTerrariumCluster(context, key);
}
