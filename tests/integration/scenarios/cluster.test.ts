import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { readHttpsResponse, waitForHttpStatusResolved } from "../assertions/http";
import type { SshHost } from "../remote/ssh";
import { runDetachedRemoteCommand } from "./common";
import { withJoinerCertificate } from "./full";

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
