import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, test } from "bun:test";
import { readHttpsResponse, curlTlsVerificationArgs, parseCurlHttpBodyResult } from "./http";

describe("HTTP assertion helpers", () => {
  test("uses curl's final status output instead of header-looking body content", () => {
    const body = [
      "HTTP/2 302",
      "location: https://auth.example.test/login",
      "",
      "HTTP/2 200",
      "",
      "terrarium-proxy-ok"
    ].join("\r\n");

    expect(parseCurlHttpBodyResult("200", body)).toEqual({
      status: 200,
      body
    });
  });

  test("rejects missing or non-status curl output", () => {
    expect(() => parseCurlHttpBodyResult("", "body")).toThrow("valid final HTTP status");
    expect(() => parseCurlHttpBodyResult("HTTP/2 302", "body")).toThrow("valid final HTTP status");
  });

  test("requires an explicit bootstrap exception to disable TLS verification", () => {
    expect(curlTlsVerificationArgs({ resolveIp: "203.0.113.10" })).toEqual([]);
    expect(curlTlsVerificationArgs({ resolveIp: "203.0.113.10", insecure: false })).toEqual([]);
    expect(curlTlsVerificationArgs({ insecure: true })).toEqual(["-k"]);
    expect(curlTlsVerificationArgs({})).toEqual([]);
    expect(() => curlTlsVerificationArgs({ caCert: "/fixture.crt" })).toThrow("explicit destination");
    expect(() => curlTlsVerificationArgs({ caCert: "/fixture.crt", resolveIp: "127.0.0.1", insecure: true })).toThrow("TLS verification");
  });

  test("rejects an invalid TLS certificate on a host-pinned loopback endpoint", async () => {
    const dir = mkdtempSync(join(tmpdir(), "terrarium-cert-"));
    try {
      execFileSync("openssl", ["req", "-new", "-newkey", "rsa:2048", "-x509", "-nodes", "-days", "1",
        "-subj", "/CN=mismatch.invalid", "-out", "cert", "-keyout", "key"], { cwd: dir, stdio: "ignore" });
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        tls: { key: Bun.file(join(dir, "key")), cert: Bun.file(join(dir, "cert")) },
        fetch: () => new Response("up")
      });
      try {
        const url = `https://probe.invalid:${server.port}/`;
        const resolveIp = "127.0.0.1";
        await expect(readHttpsResponse(url, { resolveIp })).rejects.toThrow(/certificate|ssl/i);
        expect((await readHttpsResponse(url, { resolveIp, insecure: true })).body).toBe("up");
      } finally {
        server.stop(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
