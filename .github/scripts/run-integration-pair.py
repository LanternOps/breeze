"""Run job K's two independent retry-shard commands and replay their logs in order."""
from contextlib import ExitStack
import os
import re
import selectors
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit, urlunsplit


ANSI = re.compile(rb"\x1b\[[0-9;]*m")
FAILED_LINE = re.compile(r"^\s*(?:FAIL\s|(?:×|✗)\s|❯\s.*\(.*\d+ failed\b)".encode())
# retry-shard escalates its forwarded signal to detached workers after one second.
CANCEL_GRACE_SECONDS = 2
# The second test stack: same databases and credentials as the job's, other ports.
SECOND_STACK = {
    "DATABASE_URL": ("postgresql://breeze_test:breeze_test@localhost:5433/breeze_test", 5434),
    "DATABASE_URL_APP": ("postgresql://breeze_app:breeze_test@localhost:5433/breeze_test", 5434),
    "REDIS_URL": ("redis://:breeze_test@localhost:6380", 6381),
}


def with_port(url, port):
    parts = urlsplit(url)
    userinfo = parts.netloc.rpartition("@")[0]
    netloc = f"{userinfo}@{parts.hostname}:{port}" if userinfo else f"{parts.hostname}:{port}"
    return urlunsplit(parts._replace(netloc=netloc))


class Shard:
    def __init__(self, job, suffix, command, stack):
        self.number = 2 * job - 1 if suffix == "a" else 2 * job
        args = command.copy()
        label_arg = args.index("--label") + 1
        self.label = args[label_arg] = f"{args[label_arg]}-{suffix}"
        env = os.environ.copy()
        env["BREEZE_INTEGRATION_PAIR"] = "1"
        if suffix == "b":
            env.update({
                key: with_port(os.environ.get(key) or default, port)
                for key, (default, port) in SECOND_STACK.items()
            })
        self.log = stack.enter_context(tempfile.TemporaryFile())
        self.child = subprocess.Popen(
            args + [f"--shard={self.number}/32"], env=env, start_new_session=True,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        )
        stack.callback(self.child.stdout.close)
        self.pending = bytearray()
        self.interrupted = False

    def signal_group(self, signum):
        try:
            os.killpg(self.child.pid, signum)
        except ProcessLookupError:
            pass  # Already exited.

    def record(self, line):
        # Preserve arrival times for test-timings and replay raw workflow commands.
        if not line.startswith(b"::"):
            self.log.write(f"[{time.time_ns() // 1_000_000}] ".encode())
        self.log.write(line)
        if line.startswith((b"::error", b"::warning")) or FAILED_LINE.match(ANSI.sub(b"", line)):
            line = f"[{self.label}] ".encode() + line
        elif not line.startswith(f"retry-shard: {self.label} heartbeat ".encode()):
            return
        sys.stdout.buffer.write(line if line.endswith(b"\n") else line + b"\n")
        sys.stdout.buffer.flush()

    def finish_line(self):
        if self.pending:
            self.record(bytes(self.pending))
            self.pending.clear()

    def read_ready(self, selector):
        # Read only available bytes: a partial line must never delay cancellation.
        chunk = os.read(self.child.stdout.fileno(), 65536)
        if not chunk:
            self.finish_line()
            selector.unregister(self.child.stdout)
            return
        lines = chunk.split(b"\n")
        self.pending.extend(lines[0])
        if len(lines) > 1:
            self.record(bytes(self.pending) + b"\n")
            self.pending.clear()
            for line in lines[1:-1]:
                self.record(line + b"\n")
            self.pending.extend(lines[-1])

    def replay(self):
        code = "interrupted" if self.interrupted else self.child.returncode
        print(f"::group::integration-process {self.label} shard={self.number}/32 exit={code}", flush=True)
        self.log.seek(0)
        shutil.copyfileobj(self.log, sys.stdout.buffer)
        print(f"\nintegration-process-end {self.label}\n::endgroup::", flush=True)


def collect_output(shards, selector, stop):
    while not stop():
        running = [shard for shard in shards if shard.child.poll() is None]
        if not running and not selector.get_map():
            break
        for key, _ in selector.select(timeout=0.1):
            key.data.read_ready(selector)


def main(job, command):
    if not 1 <= job <= 16:
        raise ValueError("matrix shard must be 1..16")
    cancelled = None

    def cancel(signum, _frame):
        nonlocal cancelled
        cancelled = cancelled or signum

    for signum in (signal.SIGTERM, signal.SIGINT):
        signal.signal(signum, cancel)

    with ExitStack() as stack:
        selector = stack.enter_context(selectors.DefaultSelector())
        shards = []
        try:
            for suffix in ("a", "b"):
                shard = Shard(job, suffix, command, stack)
                shards.append(shard)
                selector.register(shard.child.stdout, selectors.EVENT_READ, shard)

            collect_output(shards, selector, lambda: cancelled)
            if cancelled:
                for shard in shards:
                    shard.interrupted = shard.child.poll() is None
                    shard.signal_group(cancelled)
                deadline = time.monotonic() + CANCEL_GRACE_SECONDS
                collect_output(shards, selector, lambda: time.monotonic() >= deadline)
        finally:
            for shard in shards:
                if cancelled or shard.child.poll() is None:
                    shard.signal_group(signal.SIGKILL)

        if cancelled:
            # Drain queued bytes. Even a pipe held open outside the group cannot delay replay.
            deadline = time.monotonic() + 0.25
            collect_output(shards, selector, lambda: time.monotonic() >= deadline)
        for shard in shards:
            shard.finish_line()
        for shard in shards:
            shard.replay()
        return 128 + cancelled if cancelled else int(any(s.child.returncode != 0 for s in shards))


if __name__ == "__main__":
    sys.exit(main(int(sys.argv[1]), sys.argv[2:]))
