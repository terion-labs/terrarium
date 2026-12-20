import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { readHttpsResponse, waitForHttpStatusResolved } from "../assertions/http";
import type { SshHost } from "../remote/ssh";
import { runDetachedRemoteCommand } from "./common";
import { verifyClusterOvnWorkloads, withJoinerCertificate } from "./full";

test("the joiner fixture scopes HTTPS trust to one destination and matching SAN, then cleans up on failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "trm-traefik-"));
  const dynamic = join(root, "dynamic");
  mkdirSync(dynamic);
  const hostname = "seed.invalid";
  const ssh = {
    async exec(command: string) {
      // Exercise the real OpenSSL and Traefik fixture commands in a disposable directory.
      return execFileSync("bash", ["-c", command.replaceAll("/etc/traefik/", root + "/")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    }
  };
  let publicPath = "";
  try {
    await expect(withJoinerCertificate(ssh, hostname, async caCert => {
      publicPath = caCert;
      const [file] = readdirSync(dynamic);
      const [{ certFile, keyFile }] = parse(readFileSync(join(dynamic, file), "utf8")).tls.certificates;
      for (const path of [certFile, keyFile, caCert, join(dynamic, file)]) expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readFileSync(caCert)).toEqual(readFileSync(certFile));
      expect(readdirSync(dirname(caCert))).toEqual(["joiner.crt"]);
      const server = Bun.serve({
        hostname: "127.0.0.1", port: 0, tls: { key: Bun.file(keyFile), cert: Bun.file(certFile) },
        fetch: () => new Response("ok")
      });
      try {
        const url = `https://${hostname}:${server.port}/`;
        const resolveIp = "127.0.0.1";
        expect((await readHttpsResponse(url + "1.0", { resolveIp, caCert })).body).toBe("ok");
        expect(await waitForHttpStatusResolved(url + "ui/", [200], { resolveIp, caCert, timeoutMs: 2000 })).toBe(200);
        await expect(readHttpsResponse(url.replace(hostname, "other.invalid"), { resolveIp, caCert })).rejects.toThrow(/certificate|SSL|subject name/i);
        await expect(readHttpsResponse(url, { resolveIp })).rejects.toThrow(/certificate|SSL/i);
      } finally {
        server.stop(true);
      }
      throw new Error("simulated API failure");
    })).rejects.toThrow("simulated API failure");
    expect(existsSync(publicPath)).toBeFalse();
    expect(readdirSync(dynamic)).toEqual([]);
    expect(readdirSync(root)).toEqual(["dynamic"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

test("detached cluster join removes its command file before invoking the installer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trm-join-"));
  const path = join(dir, "command.sh");
  const ssh = {
    async execDetached(command: string) {
      writeFileSync(path, command, { mode: 0o700 });
      execFileSync("bash", [path], { cwd: dir });
    },
    async execAllowFailure() { return { exitCode: 0, stdout: "0", stderr: "" }; }
  } as unknown as SshHost;
  try {
    await runDetachedRemoteCommand(ssh, "cluster-join", 'test ! -f "$0" && touch joined');
    expect(readdirSync(dir)).toEqual(["joined"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the OVN probe checks both tunnels and sends full-sized non-fragmentable packets both ways", async () => {
  const probes: string[] = [];
  const seed = {
    async exec(command: string) {
      if (command.startsWith("lxc network get")) return "1342\n";
      if (command.startsWith("cat /sys/")) return "1420\n";
      // Exercise the remote script with one stock guest and one minimal guest.
      const fixtures = `
lxc() {
  case "$*" in
    info*) echo "Status: RUNNING" ;;
    query*cluster-a*) echo 10.0.0.2 ;;
    query*cluster-b*) echo 10.0.0.3 ;;
    "exec cluster-a-test -- ping -V") echo "ping from iputils" ;;
    "exec cluster-b-test -- ping -V") return 127 ;;
    exec*) echo "$*" ;;
  esac
}
jq() { cat; }
timeout() { shift; "$@"; }
export -f lxc jq timeout
`;
      probes.push(execFileSync("bash", ["-c", fixtures + command.replace(/^bash -lc /, "bash -c ")], {
        encoding: "utf8", timeout: 3000, env: { PATH: "/usr/bin:/bin" }
      }));
      return "";
    },
    async execAllowFailure() { return { exitCode: 0, stdout: "", stderr: "" }; }
  };
  const check = (mtu: string) => verifyClusterOvnWorkloads(seed, { exec: async () => mtu }, "seed", "joiner", "test");
  await expect(check("1399")).rejects.toThrow("WireGuard");
  await expect(check("unknown")).rejects.toThrow("WireGuard");
  expect(probes).toHaveLength(0);
  await check("1400");
  expect(probes[0]).toContain("cluster-a-test -- ping -4 -c 3 -W 5 -M do -s 1314 10.0.0.3");
  expect(probes[0]).toContain("cluster-b-test -- ping -4 -c 3 -W 5 -M do -s 1314 10.0.0.2");
  expect(probes[0]).not.toContain("cluster-a-test -- apt-get");
  expect(probes[0]).toContain("cluster-b-test -- apt-get -o Acquire::Retries=3 install -y iputils-ping");
});
