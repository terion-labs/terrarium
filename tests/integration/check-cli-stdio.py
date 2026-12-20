"""Check the compiled Linux CLI leaves the parent's pipe modes intact."""
import os
import subprocess
import sys
from contextlib import ExitStack


def check_mode(blocking, command, expected_status):
    with ExitStack() as stack:
        descriptors = []
        for index in range(3):
            reader, writer = os.pipe()
            stack.callback(os.close, reader)
            stack.callback(os.close, writer)
            fd = reader if index == 0 else writer
            os.set_blocking(fd, blocking)
            descriptors.append(fd)
        child = subprocess.run(
            [sys.argv[1], *command],
            stdin=descriptors[0], stdout=descriptors[1], stderr=descriptors[2],
            timeout=15, check=False
        )
        assert child.returncode == expected_status, (command, child.returncode)
        modes = [os.get_blocking(fd) for fd in descriptors]
        assert modes == [blocking] * 3, (command, blocking, modes)


for mode in (True, False):
    check_mode(mode, ["--version"], 0)
    check_mode(mode, ["unknown-command"], 1)
    check_mode(mode, ["help", "plan"], 0)
