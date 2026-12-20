#!/usr/bin/python3
"""Local-only substitutes for the two external services in the ZFS smoke test."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys

args = sys.argv[1:]
store = (Path(os.environ["TRM_RECOVERY_WORK"]) / "store").resolve()
bucket = "s3://recovery-fixture/"


def fail(message):
    sys.exit(message)


def aws_error(code, operation):
    # Match the actual CLI v2.44.5 diagnostics, including the exit status and leading newline.
    print(f"\naws: [ERROR]: An error occurred ({code}) when calling the {operation} operation: fixture", file=sys.stderr)
    sys.exit(254)


def option(name):
    return args[args.index(name) + 1]


def object_file(key):
    path = (store / key).resolve()
    if not path.is_relative_to(store) or path == store:
        fail("Unknown object path")
    return path


def lxc():
    if args[0] != "query":
        fail("Unexpected LXD operation")
    api = args[1].split("?")[0]
    if api == "/1.0":
        return {"environment": {"server_name": "fixture", "instance_types": ["virtual-machine"]}}
    if api == "/1.0/instances":
        return [{
            "name": "demo", "type": "virtual-machine", "architecture": "x86_64",
            "config": {"volatile.uuid": "guest-id", "user.terrarium.backup-origin": "install"},
            "devices": {"root": {"type": "disk", "path": "/", "pool": "fixture"}},
        }]
    if api == "/1.0/storage-pools/fixture":
        return {"driver": "zfs", "config": {"zfs.pool_name": os.environ["TRM_RECOVERY_POOL"]}}
    fail("Unexpected LXD query")


def aws():
    if args[:2] != ["--endpoint-url", "http://127.0.0.1:1"]:
        fail("Unexpected AWS endpoint")
    del args[:2]
    if args[:2] == ["s3", "cp"]:
        source, dest = args[2:4]
        if source.startswith(bucket):
            shutil.copyfile(object_file(source[len(bucket):]), dest)
        elif dest.startswith(bucket):
            target = object_file(dest[len(bucket):])
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)
        else:
            fail("Unexpected bucket")
        return {}
    if args[0] != "s3api" or option("--bucket") != "recovery-fixture":
        fail("Unexpected AWS command")
    if args[1] == "list-objects-v2":
        return [{
            "key": str(path.relative_to(store)),
            "modified": "2026-01-01T00:00:00Z",
            "etag": hashlib.sha256(path.read_bytes()).hexdigest(),
        } for path in object_file(option("--prefix")).rglob("*.json")] or None
    path = object_file(option("--key"))
    if args[1] == "put-object" and option("--if-none-match") == "*":
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            with path.open("xb") as output:
                output.write(Path(option("--body")).read_bytes())
        except FileExistsError:
            aws_error("412", "PutObject")
        return {}
    if not path.exists():
        if args[1] == "head-object":
            aws_error("404", "HeadObject")
        aws_error("NoSuchKey", "GetObject")
    if args[1] == "get-object":
        shutil.copyfile(path, args[-1])
        return {}
    if args[1] == "head-object":
        return {"ContentLength": path.stat().st_size}
    fail("Unexpected S3 operation")


if __name__ == "__main__":
    command = Path(sys.argv[0]).name
    if command not in {"aws", "lxc"}:
        fail("Run through the isolated recovery fixture")
    print(json.dumps(aws() if command == "aws" else lxc()))
