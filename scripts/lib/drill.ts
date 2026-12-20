import { lxcCommand, readInstance, record, waitForInstanceReady, type LxdInstance } from "./lxd-instance";
import { runInteractiveChecked } from "./common";

/** Remove all inherited devices and profiles before importing a drill copy. */
export function isolateDrillMetadata(metadata: Record<string, unknown>, token: string) {
  const guest = record(metadata.instance ?? metadata.container, "drill instance");
  const devices = record(guest.expanded_devices ?? guest.devices, "drill devices");
  const root = Object.entries(devices).find(([, value]) => {
    const device = record(value, "drill disk");
    return device.type === "disk" && device.path === "/";
  });
  if (!root) throw new Error("Drill metadata has no root disk");
  const disk = record(root[1], "root disk");
  const config: Record<string, string> = {
    "boot.autostart": "false",
    "user.terrarium.role": "restore-drill",
    "user.terrarium.drill": token
  };
  for (const [key, value] of Object.entries(record(guest.expanded_config ?? guest.config, "drill config"))) {
    if (
      typeof value === "string" &&
      /^(limits\.(cpu|memory)|volatile\.(idmap\..*|last_state\.idmap|cloud-init\.instance-id)|security\.secureboot)$/.test(key)
    )
      config[key] = value;
  }
  guest.config = config;
  guest.expanded_config = { ...config };
  guest.profiles = [];
  guest.devices = { [root[0]]: { type: "disk", path: "/", pool: disk.pool } };
  guest.expanded_devices = structuredClone(guest.devices);
  metadata.profiles = [];
  return metadata;
}

export function assertDrillGuest(guest: LxdInstance, token: string) {
  const devices = Object.values(guest.expanded_devices);
  if (
    guest.config["user.terrarium.drill"] !== token ||
    guest.config["user.terrarium.role"] !== "restore-drill" ||
    guest.status.toLowerCase() !== "stopped" ||
    guest.profiles.length ||
    guest.expanded_config["user.proxy"] ||
    Object.keys(guest.expanded_config).some(
      (key) => key.startsWith("raw.") || (key.startsWith("security.") && key !== "security.secureboot")
    ) ||
    guest.expanded_config["boot.autostart"] !== "false" ||
    devices.length !== 1 ||
    devices[0]?.type !== "disk" ||
    devices[0].path !== "/" ||
    devices[0].source
  )
    throw new Error(`Refusing to boot ${guest.name}: isolation or ownership check failed`);
}

export async function bootDrill(target: string, token: string, check?: string) {
  console.log(`Select only the temporary, disconnected copy ${target} in LXD recovery. It will be removed after the check.`);
  await runInteractiveChecked([process.env.TERRARIUM_LXD_BIN ?? "/snap/bin/lxd", "recover"]);
  const guest = await readInstance(target);
  assertDrillGuest(guest, token);
  const uuid = guest.config["volatile.uuid"];
  if (!uuid) throw new Error("Drill copy has no UUID");
  try {
    await lxcCommand(["start", target], { timeoutMs: 90_000 });
    await waitForInstanceReady(target, { timeoutMs: 180_000 });
    if (check) await lxcCommand(["exec", target, "--", check], { timeoutMs: 60_000 });
  } finally {
    const current = await readInstance(target);
    if (current.config["volatile.uuid"] !== uuid || current.config["user.terrarium.drill"] !== token) {
      throw new Error(`Temporary copy ${target} changed ownership. Inspect it manually`);
    }
    await lxcCommand(["delete", target, "--force"], { timeoutMs: 90_000 });
  }
}
