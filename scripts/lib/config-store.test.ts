import { describe, expect, test } from "bun:test";
import { statSync, existsSync, chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readConfigSnapshot,
  exportClusterStoreToConfigFile,
  hasConfigDocument,
  importConfigFileToClusterStore,
  readConfigDocument,
  writeConfigDocument
} from "./config-store";

function withEnv<T>(updates: Record<string, string | undefined>, run: () => T): T {
  const previous = new Map<string, string | undefined>();
  for (const key of Object.keys(updates)) {
    previous.set(key, process.env[key]);
    const value = updates[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  try {
    return run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function fakeCurl(tempDir: string): string {
  const binary = join(tempDir, "curl");
  const store = join(tempDir, "cluster-value");
  const argsLog = join(tempDir, "curl-args");
  const bodyLog = join(tempDir, "curl-body");
  writeFileSync(
    binary,
    `#!/usr/bin/env bash
set -euo pipefail
store=${JSON.stringify(store)}
args_log=${JSON.stringify(argsLog)}
body_log=${JSON.stringify(bodyLog)}
if [[ "$*" != *"-X PUT"* ]]; then
  if [[ -e "$store.offline" ]]; then exit 7; fi
  printf 'HTTP/1.1 200 OK\\r\\nETag: "revision-1"\\r\\n\\r\\n'
  if [[ -f "$store" ]]; then
    printf '{"metadata":{"config":{"user.terrarium.config_b64":"%s"}}}' "$(cat "$store")"
  else
    printf '{"metadata":{"config":{"features.images":"true"}}}'
  fi
  exit 0
fi
printf '%s\\n' "$*" > "$args_log"
[[ "$*" = *'If-Match: "revision-1"'* ]] || exit 9
if [[ -f "$store.conflict" ]]; then
  printf 'HTTP/1.1 412 Precondition Failed\\r\\n\\r\\n'
  exit 0
fi
body="$(cat)"
printf '%s' "$body" > "$body_log"
printf '%s' "$body" | sed -n 's/.*"user\\.terrarium\\.config_b64":"\\([^"]*\\)".*/\\1/p' > "$store"
printf 'HTTP/1.1 200 OK\\r\\n\\r\\n{}'
`
  );
  chmodSync(binary, 0o755);
  return binary;
}

describe("Terrarium config store", () => {
  test("auto mode keeps non-canonical paths file-backed", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "terrarium-config-store-"));
    try {
      const configPath = join(tempDir, "test-config.yaml");
      writeFileSync(configPath, "terrarium_public_ip: 203.0.113.10\n", "utf8");

      withEnv(
        {
          TERRARIUM_CONFIG_BACKEND: "auto",
          TERRARIUM_CONFIG_PATH: join(tempDir, "canonical.yaml"),
          TERRARIUM_LXC_BIN: join(tempDir, "missing-lxc")
        },
        () => {
          expect(readConfigDocument(configPath, "test")).toBe("terrarium_public_ip: 203.0.113.10\n");
        }
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("imports the canonical file into the LXD dqlite-backed project store", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "terrarium-config-store-"));
    try {
      const configPath = join(tempDir, "config.yaml");

      const curl = fakeCurl(tempDir);
      writeFileSync(configPath, "terrarium_root_domain: example.test\n", "utf8");

      withEnv(
        {
          TERRARIUM_CONFIG_BACKEND: "lxd-dqlite",
          TERRARIUM_CONFIG_PATH: configPath,

          TERRARIUM_CURL_BIN: curl,
          TERRARIUM_LXD_SOCKET: join(tempDir, "lxd.sock")
        },
        () => {
          importConfigFileToClusterStore(configPath, "test");
          expect(readConfigDocument(configPath, "test")).toBe("terrarium_root_domain: example.test\n");
          expect(readFileSync(join(tempDir, "curl-args"), "utf8")).not.toContain(Buffer.from("terrarium_root_domain: example.test\n").toString("base64"));
          expect(readFileSync(join(tempDir, "curl-body"), "utf8")).toContain("user.terrarium.config_b64");
        }
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("writes and exports canonical config through the cluster store", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "terrarium-config-store-"));
    try {
      const configPath = join(tempDir, "config.yaml");

      const curl = fakeCurl(tempDir);

      withEnv(
        {
          TERRARIUM_CONFIG_BACKEND: "lxd-dqlite",
          TERRARIUM_CONFIG_PATH: configPath,

          TERRARIUM_CURL_BIN: curl,
          TERRARIUM_LXD_SOCKET: join(tempDir, "lxd.sock")
        },
        () => {
          writeConfigDocument(configPath, "terrarium_email: ops@example.test\n", { requireClusterStore: true });
          expect(hasConfigDocument(configPath, "test")).toBe(true);
          expect(() => readFileSync(configPath, "utf8")).toThrow();
          expect(exportClusterStoreToConfigFile(configPath, "test")).toBe(true);
          expect(readFileSync(configPath, "utf8")).toBe("terrarium_email: ops@example.test\n");
        }
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

test("exports only read LXD, preserve privacy and cannot overwrite concurrent edits", () => {
  const dir = mkdtempSync(join(tmpdir(), "terrarium-config-"));
  const path = join(dir, "canonical.yaml");
  const store = join(dir, "cluster-value");
  const content = "terrarium_email: owner@site.test\n";
  const put = (s: string) => writeFileSync(store, Buffer.from(s).toString("base64"));
  try {
    withEnv({ TERRARIUM_CONFIG_BACKEND: "auto", TERRARIUM_CURL_BIN: fakeCurl(dir), TERRARIUM_CONFIG_PATH: path }, () => {
      put(content);
      const saved = readConfigSnapshot(path);
      writeFileSync(path, "stale: yes", { mode: 0o644 });
      expect(exportClusterStoreToConfigFile(path, "test")).toBe(true);
      expect(readFileSync(path, "utf8")).toBe(content);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(existsSync(join(dir, "curl-args"))).toBe(false);
      const save = () => writeConfigDocument(path, "domain: first", { expectedRevision: saved.revision });
      put("domain: second");
      expect(save).toThrow(/concurrently/);
      put(content);
      writeFileSync(store + ".conflict", "");
      expect(save).toThrow(/concurrently/);
      writeFileSync(store, "!!");
      expect(() => readConfigSnapshot(path)).toThrow(/Invalid encoded/);
      writeFileSync(store + ".offline", "");
      expect(() => readConfigSnapshot(path)).toThrow(/unavailable/);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
