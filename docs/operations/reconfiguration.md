# Reconfiguration

Terrarium is designed to be flexible. You don't need to reinstall your server or start from scratch just because you want to change your domain name, switch your login provider, or enable off-site backups. You can reconfigure everything in place safely.

## Where Terrarium Stores Your Settings

Terrarium stores its configuration inside LXD's highly available internal database (`dqlite`). This means that if you have a cluster of servers, they all share the exact same configuration automatically.

Terrarium keeps your saved settings in LXD's dqlite-backed config store. A root-only YAML copy can be created when needed with `terrariumctl config export`.

Whenever you run a `terrariumctl set ...` command, Terrarium updates the database, updates the text file, and then seamlessly applies the changes to your system. (It's smart enough to skip the heavy OS-hardening steps during routine updates, making reconfigurations very fast).

If you want to update Terrarium itself, use:

```bash
terrariumctl update
```

That refreshes the installed Terrarium release under `/opt/terrarium`, installs any updated Ansible collection requirements, and reapplies the saved configuration without asking the initial install questions again. The interactive installer detects saved configuration in LXD or the local file and offers an update or an explicit reinstall. An unattended install refuses to replace a configured host, even with `--yes`. Use `trm update` for upgrades or `trm reconfigure` to reapply the current settings.

## Upgrade recovery

Use the new release's verified `install.sh --update` when upgrading from 0.0.40. Its older installed updater replaces files before checking the runtime. The new updater prepares a sibling directory, checks the executable and offline Python dependencies, installs collections, then checks the playbook with your saved configuration. The switch requires a filesystem that supports Linux atomic exchange.

The updater retains the previous tree and CLI in the release directory printed after the switch. Budget space for both versions. Keep directories referenced by the active or previous symlinks. A failed reconciliation restores the previous code. Check service, database and configuration changes separately before retrying. Keep a tested off-host backup.

An interrupted update blocks the next run. Inspect `/opt/.terrarium-updates/pending/activation.json` and confirm the recorded process has exited. Compare `readlink -f /opt/terrarium` with the recorded candidate. During preparation the installed tree stays active. After a switch, verify the CLI against the active tree and check for partial database migrations before reconfiguring. Preserve the entire release directory. Move the pending directory aside only after confirming the installation and its CLI are consistent.

## The Main Reconfiguration Commands

Here are the commands you'll use to change how Terrarium behaves:

- `terrariumctl set domains`
- `terrariumctl set emails`
- `terrariumctl set idp`
- `terrariumctl set s3`
- `terrariumctl set syncoid`

*(If you ever need to manually force Terrarium to re-apply its configuration across the entire host, you can run `terrariumctl reconfigure`)*

---

## Examples: How to Change Your Setup

### 1. Change Your Domain Name
Want to switch from the default `traefik.me` domain to your own custom domain?

```bash
terrariumctl set domains example.com
```

Terrarium will automatically update Traefik, request new SSL certificates from Let's Encrypt, and update your dashboard URLs to `manage.example.com`, `lxd.example.com`, etc.

### 2. Update Your Contact / SSL Emails
If you need to change the email address used for Let's Encrypt certificates or system alerts:

```bash
terrariumctl set emails --email ops@example.com --acme-email certs@example.com
```

### 3. Switch Between Local and External Logins (IDP)
Decided you want to switch between built-in ZITADEL, built-in Logto, and your company's external OIDC provider?

First, securely save your new OIDC secret to a file:
```bash
install -m 600 /dev/null /root/terrarium-oidc-secret
printf '%s\n' 'super-secret' > /root/terrarium-oidc-secret
```

Then, tell Terrarium to switch to external generic OIDC mode:
```bash
terrariumctl set idp oidc \
  --oidc https://issuer.example.com \
  --oidc-client terrarium \
  --oidc-secret-file /root/terrarium-oidc-secret \
  --admin-group terrarium-admins
```
Terrarium will automatically test the connection to your new provider before applying the changes to ensure you don't accidentally lock yourself out. If you omit `--provider`, external OIDC keeps the compatibility defaults: `groups` claim and `openid profile email` scopes.

For external Logto or Logto Cloud, select the Logto provider defaults:
```bash
terrariumctl set idp oidc --provider logto \
  --oidc https://tenant.logto.app/oidc \
  --oidc-client terrarium \
  --oidc-secret-file /root/terrarium-oidc-secret \
  --admin-group terrarium-admins
```
Logto defaults to the `roles` claim and `openid profile email roles` scopes for oauth2-proxy, LXD, and published-route auth unless you pass explicit claim/scope overrides.

Switch back to local ZITADEL:
```bash
terrariumctl set idp local --provider zitadel
```

Switch to local Logto:
```bash
terrariumctl set idp local --provider logto
```

Switching local providers reuses the managed IdP system instance. Review backups before switching providers on a production host.

#### Identity service images and database upgrades

New ZITADEL installations use version `v4.22.1` with separate pinned image digests for the API and login service. During an upgrade Terrarium keeps the saved `terrarium_zitadel_version`. Older exports may omit this field. In that case Terrarium checks the existing Compose stack inside the IdP guest. For a legacy PostgreSQL data directory with a `PG_VERSION` file and no Compose stack, it retains `v4.13.0`. Unexpected data or mismatched image versions stop automatic selection. Check the guest before supplying an explicit version.

To inspect the images currently configured in the default ZITADEL instance, list only their references. The full Compose file contains credentials.

```bash
lxc --project default exec terrarium-idp -- docker compose \
  -f /var/lib/terrarium/zitadel/docker-compose.yml config --images
```

For a planned database upgrade, review the [ZITADEL releases](https://github.com/zitadel/zitadel/releases) between your current and target versions. Confirm the required migration sequence in a disposable copy. Schedule a maintenance window and keep an independent SSH session open.

1. Run `trm idp backup`. Confirm you can restore the IdP database, master key and host configuration from protected off-host copies.
2. On one member, pause concurrent configuration changes. Run `trm config export`. Keep a protected copy of the original YAML. Set `terrarium_zitadel_version: v4.22.1` in `/etc/terrarium/config.yaml` only when ready to run setup against that database.
3. Run `trm config import` and `trm reconfigure`. Inspect `trm idp status` and test management, LXD and protected application logins. Confirm the selected image references and remove any remaining temporary plaintext export.
4. If setup fails, inspect the database state before retrying. Restoring older code or changing a tag cannot undo a database migration. Restore the matching database, secrets and configuration together if recovery is needed.

New public fallback references use Logto `1.47.0`, PostgreSQL `17.10-alpine3.22` and oauth2-proxy `v7.15.6`. Saved image references, Docker Hardened Images and their mirrors keep their existing selection. To adopt a fallback on a host with saved pins, review and explicitly update the relevant `terrarium_logto_app_image`, `terrarium_logto_postgres_image`, `terrarium_zitadel_postgres_image` or `terrarium_oauth2_proxy_image` in a protected export. Use the complete digest-pinned value from the installed `ansible/site.yml` and follow the same backup and validation process.

### 4. Enable S3 Disaster Recovery Backups
Ready to start automatically exporting your ZFS snapshots to an off-site S3 bucket?

Securely save your S3 secret key:
```bash
install -m 600 /dev/null /root/terrarium-s3-secret
printf '%s\n' 'replace-with-real-secret' > /root/terrarium-s3-secret
```

Then enable S3 exports:
```bash
terrariumctl set s3 \
  --enable \
  --s3-endpoint https://nbg1.your-objectstorage.com \
  --s3-bucket terrarium-backups \
  --s3-region eu-central \
  --s3-access-key YOUR_ACCESS_KEY \
  --s3-secret-key-file /root/terrarium-s3-secret
```
Terrarium will verify the credentials by uploading and deleting a test file before saving the configuration.

### 5. Enable Syncoid Replication
If you have a second ZFS server and want to continuously mirror your snapshots to it:

```bash
terrariumctl set syncoid \
  --enable \
  --syncoid-target root@backup-host \
  --syncoid-target-dataset backup/terrarium \
  --syncoid-ssh-key /root/.ssh/id_ed25519
```

---

## What Actually Happens When You Reconfigure?

Terrarium is designed to be non-disruptive. When you change a setting:
- Traefik routing changes trigger a graceful Traefik restart.
- IDP changes re-render and restart the `oauth2-proxy` without dropping active container traffic.
- Local ZITADEL or Logto settings are updated inside the managed `terrarium-idp` system instance when local IDP mode is enabled.
- Terrarium automatically runs `terrariumctl proxy sync` to ensure all your published apps reflect the new domains and authentication rules.

## VM profiles and backups

Reconfiguration installs or refreshes `vm`, `vm-dev` and the managed ingress profile alongside the container profiles. Keep local customizations in separate profiles. Existing instances keep their type; applying a VM profile cannot convert a container into a VM. Backup configuration resolves each member’s physical ZFS dataset independently of the LXD pool label and includes complete VM snapshot sets.
