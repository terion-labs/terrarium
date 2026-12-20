# Getting Started

Use a fresh Ubuntu 24.04 or 26.04 host with root access over SSH. Keep your provider console available while you check the new login.

1. **[Choose storage](./storage)**. Use a file on a single disk or identify a dedicated empty volume by its stable device ID. Check capacity and existing data before installation.
2. **[Install Terrarium](./installation)**. Review the storage plan, select your login method and check the services with `trm doctor`.
3. **[Launch a private instance](./creating-first-instance)**. Start a container, inspect it with `trm inspect my-first-app` and try `trm exec my-first-app` before publishing a route.

## Choose your next task

- [Find your provider](../providers/) or [configure a domain and sign-in](./domains-and-auth).
- [Open the management dashboards](./management-guis) or [launch a Linux VM](./virtual-machines).
- [Template a deployment](./templating), [share data between containers](./shared-data-between-containers) or [attach external storage](./external-shared-storage).
- [Restore a separate copy and verify its contents](../operations/backups-and-restore).
