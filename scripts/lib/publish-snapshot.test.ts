import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { S3Catalog, s3Code, s3Connection } from "./s3-catalog";
import { readExportCheckpoint } from "./s3-backup-sets";
import { publishSnapshotSet } from "./publish-snapshot";
import { instanceComponents } from "./lxd-storage";
import type { BackupManifest } from "./backup-manifest";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const work = mkdtempSync(join(tmpdir(), "mock-s3-"));
  directories.push(work);
  const objects = new Map<string, string>();
  const settings = { interrupt: false, ignoreCondition: false, alterManifest: false, uploads: 0, downloads: [] as string[] };
  const catalog = new S3Catalog(
    s3Connection({ terrarium_s3_bucket: "fixture" }),
    work,
    async (args) => {
      const flag = (name: string) => args[args.indexOf(name) + 1]!;
      const key = flag("--key");
      const ok = (data = {}) => ({ exitCode: 0, stdout: JSON.stringify(data), stderr: "" });
      const fail = (stderr: string) => ({ exitCode: 1, stdout: "", stderr });
      const serviceError = (code: string, operation: string) => ({
        exitCode: 254,
        stdout: "",
        stderr: `\naws: [ERROR]: An error occurred (${code}) when calling the ${operation} operation: mock message\n`
      });
      switch (args[2]) {
        case "put-object":
          expect(flag("--if-none-match")).toBe("*");
          if (settings.interrupt) return fail("simulated interruption");
          if (objects.has(key) && !settings.ignoreCondition) return serviceError("PreconditionFailed", "PutObject");
          const body = readFileSync(flag("--body"), "utf8");
          objects.set(key, settings.alterManifest ? JSON.stringify({ ...JSON.parse(body), architecture: "wrong" }) : body);
          return ok();
        case "get-object":
          settings.downloads.push(key);
          if (!objects.has(key)) return serviceError("NoSuchKey", "GetObject");
          writeFileSync(args.at(-1)!, objects.get(key)!);
          return ok();
        case "head-object":
          return objects.has(key) ? ok({ ContentLength: objects.get(key)!.length }) : serviceError("404", "HeadObject");
        case "list-objects-v2":
          return ok(
            Array.from(objects.keys())
              .filter((k) => k.startsWith(flag("--prefix")))
              .map((key) => ({ key, etag: createHash("sha256").update(objects.get(key)!).digest("hex") }))
          );
        case "cp":
          settings.uploads++;
          objects.set(args[4]!.slice("s3://fixture/".length), readFileSync(args[3]!, "utf8"));
          return ok();
        default:
          throw new Error("Unexpected command " + args[2]);
      }
    },
    join(work, "index")
  );
  const save = async (suffix: string, checkpoint?: BackupManifest, guid = suffix.charCodeAt(0)) => {
    const snapshots = instanceComponents("tank", "virtual-machine", "app").map((part, i) => ({
      ...part,
      snapshot: part.dataset + "@" + suffix,
      guid: String(guid + i),
      txg: String(guid)
    }));
    return publishSnapshotSet(
      catalog,
      {
        snapshots,
        installation: "install",
        instance: "app",
        instance_uuid: "uuid",
        instance_type: "virtual-machine",
        pool: "tank",
        architecture: "x86_64",
        checkpoint: checkpoint?.id
      },
      async (parent) => parent.snapshot < suffix,
      async (parent, key) => {
        const data = suffix + (parent ? "-incremental" : "-full");
        const file = join(work, "stream");
        writeFileSync(file, data);
        const components = [];
        for (const snapshot of snapshots) {
          const part = {
            ...snapshot,
            object_key: key(snapshot),
            bytes: data.length,
            sha256: createHash("sha256").update(data).digest("hex")
          };
          await catalog.upload(file, part);
          components.push(part);
        }
        return components;
      },
      () => Date.UTC(2026, 0, 1)
    ); // Same tick for every generation.
  };
  return { objects, catalog, save, settings };
}

test("A → B → C → B preserves all streams, timestamps and parent links even if writes would fail", async () => {
  const { save, catalog, objects, settings } = fixture();
  const a = await save("A");
  const b = await save("B", a);
  const c = await save("C", b);
  expect(Date.parse(b.created_at) - Date.parse(a.created_at)).toBe(1);
  expect(Date.parse(c.created_at) - Date.parse(b.created_at)).toBe(1);
  const before = [...objects];
  settings.interrupt = true;
  expect(await save("B", c)).toEqual(b);
  expect([...objects]).toEqual(before);
  expect(await catalog.chain(c, true)).toEqual([a, b, c]);
  await expect(save("B", c, 999)).rejects.toThrow("different contents");
  expect(settings.uploads).toBe(6);
});

test("interruption leaves no published manifest, retry uses fresh generation, competing writers adopt one manifest", async () => {
  const { save, objects, catalog, settings } = fixture();
  settings.interrupt = true;
  await expect(save("A")).rejects.toThrow("Conditional S3 write failed");
  expect(await catalog.keys()).toHaveLength(0);
  const orphan = [...objects.keys()];
  settings.interrupt = false;
  const [left, right] = await Promise.all([save("A"), save("A")]);
  expect(left).toEqual(right);
  expect(await catalog.keys()).toHaveLength(1);
  expect(await catalog.chain(left, true)).toEqual([left]);
  expect(left.components.every((c) => !orphan.includes(c.object_key))).toBeTrue();
});

test("a missing ancestor invalidates reuse and forces a full baseline for the next snapshot", async () => {
  const { save, objects } = fixture();
  const a = await save("A");
  const b = await save("B", a);
  objects.delete(a.components[1]!.object_key);
  await expect(save("B", b)).rejects.toThrow("Missing backup stream");
  expect((await save("C", b)).parent).toBeNull();
});

test("rejects an endpoint silently ignoring conditional writes", async () => {
  const { catalog, settings } = fixture();
  await catalog.checkConditionalWrites();
  settings.ignoreCondition = true;
  await expect(catalog.checkConditionalWrites()).rejects.toThrow("ignored");
});

test("selection skips malformed unrelated guests, refetches the selected chain and rebuilds changed index entries", async () => {
  const { save, catalog, objects, settings } = fixture();
  const old = await save("A");
  const b = await save("B", old);
  objects.set("terrarium/manifests-v3/install/default/other/uuid/bad.json", "invalid");
  await catalog.select("app", "");
  settings.downloads.length = 0;
  expect(await catalog.select("app", "")).toEqual([old, b]);
  expect(settings.downloads).toEqual([b, old].map((item) => "terrarium/manifests-v3/" + item.id + ".json"));
  const key = "terrarium/manifests-v3/" + old.id + ".json";
  objects.set(key, "invalid");
  await expect(catalog.select("app", "")).rejects.toThrow();
  objects.set(key, JSON.stringify(old));
  expect(await catalog.select("app", b.id)).toEqual([old, b]);
});

test("old v2 full generations remain readable as parents of new v3 sets", async () => {
  const { save, catalog, objects } = fixture();
  const a = await save("A");
  const legacy = {
    ...a,
    version: 2 as const,
    generation: undefined,
    components: a.components.map((part) => {
      const object_key = "terrarium/streams-v2/" + a.id + "/" + part.role + ".zfs.zst";
      objects.set(object_key, objects.get(part.object_key)!);
      objects.delete(part.object_key);
      return { ...part, object_key };
    })
  };
  objects.delete("terrarium/manifests-v3/" + a.id + ".json");
  objects.set("terrarium/manifests-v2/" + a.id + ".json", JSON.stringify(legacy));
  const b = await save("B", legacy);
  expect(b.parent).toBe(a.id);
  expect(await catalog.select("app", b.id)).toEqual([legacy, b]);
  expect((await save("A", b)).version).toBe(2);
});

test.each(["", "aws: [ERROR]: "])("S3 rejects access errors even with a misleading provider body, prefix %p", async (prefix) => {
  const config = { terrarium_s3_bucket: "fixture" };
  expect(() => s3Connection({ ...config, terrarium_s3_endpoint: "https://user:private@host.test" })).toThrow(/^Use an HTTP/);
  const work = mkdtempSync(join(tmpdir(), "mock-s3-"));
  directories.push(work);
  const catalog = new S3Catalog(s3Connection(config), work, async () => ({
    exitCode: 1,
    stdout: "",
    stderr: prefix + "An error occurred (AccessDenied) when calling the GetObject operation: private request id 404"
  }));
  await expect(catalog.get("point")).rejects.toThrow(/^Cannot inspect terrarium\/manifests-v3\/point.json: AccessDenied$/);
});

test("readback must match the whole committed manifest even when the generation is intact", async () => {
  const { save, settings } = fixture();
  settings.alterManifest = true;
  await expect(save("A")).rejects.toThrow("Could not verify published manifest");
});

test("an unreadable checkpoint uses the authoritative remote catalog for the next incremental", async () => {
  const { save, catalog } = fixture();
  const a = await save("A");
  const path = join(catalog.work, "last.json");
  writeFileSync(path, JSON.stringify(a));
  expect(readExportCheckpoint(path)).toBe(a.id);
  writeFileSync(path, '{"id":');
  expect(readExportCheckpoint(path)).toBeUndefined();
  expect((await save("B")).parent).toBe(a.id);
});

test("rejects mismatched parent identities before trying any other key", async () => {
  const { save, catalog, objects, settings } = fixture();
  const a = await save("A");
  const key = "terrarium/manifests-v3/" + a.id + ".json";
  for (const parent of ["", "../other", "install/default/another/uuid/Z"]) {
    settings.downloads.length = 0;
    objects.set(key, JSON.stringify({ ...a, parent }));
    await expect(catalog.select("app", a.id)).rejects.toThrow("parent identity");
    expect(settings.downloads).toEqual([key]);
  }
});

test("structured AWS errors use only the service code, never statuses from arbitrary error details", () => {
  const classify = (value: object) => s3Code({ exitCode: 254, stderr: JSON.stringify(value) });
  expect(classify({ Code: "412", Message: "Precondition Failed" })).toBe("412");
  expect(classify({ Code: "NoSuchKey" })).toBe("NoSuchKey");
  expect(classify({ Code: "AccessDenied", Message: "NoSuchKey" })).toBe("AccessDenied");
  expect(classify({ Message: "PreconditionFailed" })).toBe("AWS CLI exit 254");
});

test("configured S3 uses conditional PUT and distinguishes a bodyless precondition response from a denial", async () => {
  const calls: string[] = [];
  let status = 412;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (!searchParams.has("X-Amz-Signature")) return new Response(null, { status: 400 });
      if (request.method === "GET") return new Response(null, { status });
      if (request.headers.get("If-None-Match") !== "*") return new Response(null, { status: 400 });
      calls.push(request.method + " " + pathname + " " + await request.text());
      return new Response(null, { status: calls.length === 1 ? 200 : status });
    }
  });
  try {
    const catalog = new S3Catalog(s3Connection({
      terrarium_s3_endpoint: server.url.origin, terrarium_s3_bucket: "fixture",
      terrarium_s3_access_key: "example", terrarium_s3_secret_key: "test-secret"
    }), tmpdir());
    await catalog.checkConditionalWrites();
    expect(calls).toEqual(["PUT /fixture/terrarium/probes/conditional-create one", "PUT /fixture/terrarium/probes/conditional-create two"]);
    status = 404;
    expect(await catalog.get("missing")).toBeUndefined();
    status = 403;
    await expect(catalog.get("private")).rejects.toThrow("HTTP 403");
    await expect(catalog.checkConditionalWrites()).rejects.toThrow(/^Conditional S3 write failed with HTTP 403$/);
    status = 302;
    await expect(catalog.checkConditionalWrites()).rejects.toThrow(/^(Conditional S3 write failed with HTTP 302|Cannot confirm S3 catalog request. Check connectivity and retry.)$/);
  } finally {
    server.stop(true);
  }
});
