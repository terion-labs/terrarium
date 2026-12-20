import { IntegrationContext } from "../context";
import { ExternalOidcFixture, ManagedHost } from "../types";
import {
  assertInstalledHost,
  captureFailureArtifacts,
  createHttpFixtureContainer,
  createLaunchFixtureContainer,
  exerciseReconfiguration,
  expectedRouteAuthRedirectUris,
  installSyncoidKey,
  installTerrarium,
  provisionHost,
  readLocalAdmin,
  switchBackToLocalIdp,
  switchToExternalOidc,
  verifyLxdApi,
  verifyLocalBackupRestore,
  verifyManagementSurfaces,
  verifyProtectedRoutes,
  verifyS3BackupRestore,
  verifySyncoid,
  waitForTerrariumPublicEndpoints
} from "./common";
import { expectHttpBodyContains, waitForHttpStatusResolved } from "../assertions/http";

/** Runs the high-signal real-infra smoke suite on one primary and one replica host. */
export async function runSmokeSuite(context: IntegrationContext): Promise<void> {
  await context.externalOidcProvider.verifyManagementAccess();
  const sshKeyId = await context.registerHetznerKey(`terrarium-${context.config.slug}`);
  const syncoidTargetDataset = `terrarium/replicated-${context.config.slug}`;
  const replica = await provisionHost(context, { label: "replica", withVolume: false }, sshKeyId);
  const replicaSsh = context.ssh(replica);
  let primary: ManagedHost | undefined;

  try {
    await context.publicDns.waitForHosts(
      [replica.domains.manage, replica.domains.proxy, replica.domains.lxd, replica.domains.auth],
      replica.server.ipv4
    );

    await installTerrarium(context, replica, {
      idpMode: "local",
      storageMode: "file",
      storageSize: "32G"
    });

    primary = await provisionHost(context, { label: "primary", withVolume: true }, sshKeyId);
    const primarySsh = context.ssh(primary);
    const rootDomain = context.publicDns.rootDomain(primary.server.ipv4);

    await context.publicDns.waitForHosts(
      [primary.domains.manage, primary.domains.proxy, primary.domains.lxd, primary.domains.auth],
      primary.server.ipv4
    );

    await installSyncoidKey(primarySsh, context.config.sshPrivateKey, context.config.sshPublicKey, replica.server.ipv4);

    await installTerrarium(context, primary, {
      idpMode: "local",
      storageMode: "disk",
      enableS3: true,
      enableSyncoid: true,
      syncoidTarget: `root@${replica.server.ipv4}`,
      syncoidTargetDataset,
      syncoidSshKey: "/root/.ssh/id_ed25519"
    });

    await assertInstalledHost(primarySsh);
    await assertInstalledHost(replicaSsh);
    await waitForTerrariumPublicEndpoints(primary, true, context.config.idpProvider);

    const localAdmin = await readLocalAdmin(context, primarySsh);
    await verifyManagementSurfaces(context, primary, localAdmin);
    await verifyLxdApi(primary, context);

    const plainRoute = `https://plain-${context.config.slug}.${rootDomain}:8080`;
    const authRoute = `https://auth-${context.config.slug}.${rootDomain}:8080@auth`;
    await createHttpFixtureContainer(primarySsh, `proxy-${context.config.slug}`, [plainRoute, authRoute], "terrarium-proxy-ok");
    await expectHttpBodyContains(`https://plain-${context.config.slug}.${rootDomain}`, "terrarium-proxy-ok", {
      resolveIp: primary.server.ipv4
    });
    await waitForHttpStatusResolved(`https://auth-${context.config.slug}.${rootDomain}`, [302], {
      resolveIp: primary.server.ipv4
    });

    const launchRouteHost = `launch-${context.config.slug}.${rootDomain}`;
    await createLaunchFixtureContainer(
      primarySsh,
      `launch-${context.config.slug}`,
      `https://${launchRouteHost}:8080`,
      "terrarium-launch-ok"
    );
    await expectHttpBodyContains(`https://${launchRouteHost}`, "terrarium-launch-ok", {
      resolveIp: primary.server.ipv4
    });

    // Keep the selected point stable between writing v3 and restoring v1.
    const timers = "terrarium-s3-backup.timer terrarium-syncoid.timer";
    await primarySsh.exec("systemctl stop " + timers);
    try {
      await primarySsh.exec(`timeout 900 bash -ec '
        while true; do
          states=$(systemctl show -p ActiveState --value terrarium-s3-backup.service terrarium-syncoid.service)
          if ! grep -Eq "^(activating|active|deactivating|reloading)$" <<< "$states"; then break; fi
          sleep 5
        done'`,
        { timeoutMs: 930000 });
      await verifyLocalBackupRestore(primarySsh, `proxy-${context.config.slug}`);
      await verifyS3BackupRestore(primarySsh, `proxy-${context.config.slug}`);
      await verifySyncoid(primarySsh, replicaSsh, syncoidTargetDataset, `proxy-${context.config.slug}`);
    } finally {
      await primarySsh.exec("systemctl start " + timers);
    }

    const prefix = context.fixtureRolePrefix(context.config.slug);
    const externalRouteLabels = [
      `https://auth-${context.config.slug}.${rootDomain}:8080@auth`,
      `https://group-${context.config.slug}.${rootDomain}:8080@auth:${prefix}agents,${prefix}admins`
    ];
    const routeCallbackUris = expectedRouteAuthRedirectUris(externalRouteLabels);
    const externalFixture: ExternalOidcFixture = await context.provisionExternalOidcFixture(
      context.config.slug,
      primary.domains,
      "terrarium-admins",
      routeCallbackUris
    );
    await switchToExternalOidc(context, primary, externalFixture);

    await createHttpFixtureContainer(
      primarySsh,
      `proxy-${context.config.slug}`,
      [
        `https://plain-${context.config.slug}.${rootDomain}:8080`,
        ...externalRouteLabels
      ],
      "terrarium-proxy-ok"
    );
    await verifyProtectedRoutes(
      context,
      primary,
      externalFixture,
      `plain-${context.config.slug}.${rootDomain}`,
      `auth-${context.config.slug}.${rootDomain}`,
      `group-${context.config.slug}.${rootDomain}`,
      "terrarium-proxy-ok"
    );

    await switchBackToLocalIdp(context, primary);
    await exerciseReconfiguration(context, primary);
  } catch (error) {
    await captureFailureArtifacts(context, [primary, replica].filter((host): host is ManagedHost => Boolean(host)));
    throw error;
  }
}
