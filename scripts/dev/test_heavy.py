"""Exercise the repository wrapper against an isolated two-slot pool."""
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest


HEAVY = Path(__file__).with_name("heavy").resolve()


class HeavyTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.env = dict(os.environ, HEAVY_DIR=directory.name, HEAVY_POOL="2")

    def run_heavy(self, *args):
        return subprocess.run([HEAVY, *args], env=self.env, capture_output=True,
                              text=True, timeout=15)

    def holder(self, name, weight):
        # Touch a readiness marker only after acquisition. Removing it releases the child.
        marker = self.root / name
        code = ("from pathlib import Path\nimport sys,time\np=Path(sys.argv[1])\n"
                "p.touch()\nwhile p.exists(): time.sleep(.02)")
        process = subprocess.Popen([HEAVY, "--slots", str(weight), "--wait", "10",
                                    "--", sys.executable, "-c", code, marker],
                                   env=self.env, start_new_session=True)

        def cleanup():
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()

        self.addCleanup(cleanup)
        return process, marker

    def ready(self, marker):
        deadline = time.monotonic() + 10
        while not marker.exists() and time.monotonic() < deadline:
            time.sleep(.02)
        self.assertTrue(marker.exists())

    def test_exit_codes(self):
        for code in (0, 1, 42):
            self.assertEqual(self.run_heavy("--", "sh", "-c", f"exit {code}").returncode, code)

    def test_sigterm_terminates_child(self):
        holder, marker = self.holder("child", 1)
        self.ready(marker)
        holder.terminate()
        self.assertEqual(holder.wait(timeout=10), 128 + signal.SIGTERM)
        with self.assertRaises(ProcessLookupError):
            os.killpg(holder.pid, 0)

    def test_signal_during_child_startup(self):
        # Deliver the signal after the child starts, before Popen returns its handle.
        wrapper = """
import os, runpy, subprocess, sys
signum = int(sys.argv.pop(1))
sys.argv.pop(0)
spawn = subprocess.Popen
def interrupted_spawn(*args, **kwargs):
    child = spawn(*args, **kwargs)
    os.kill(os.getpid(), signum)
    return child
subprocess.Popen = interrupted_spawn
runpy.run_path(sys.argv[0], run_name="__main__")
"""
        for sig in (signal.SIGTERM, signal.SIGHUP):
            with self.subTest(sig=sig):
                process = subprocess.run([sys.executable, "-c", wrapper, str(int(sig)),
                                          HEAVY, "--", "sleep", "1"], env=self.env,
                                         timeout=10)
                self.assertEqual(process.returncode, 128 + sig)

    def test_wait_for_all_slots(self):
        first, a = self.holder("first", 1)
        second, b = self.holder("second", 1)
        self.ready(a)
        self.ready(b)
        for weight in ("1", "2"):
            blocked = self.run_heavy("--slots", weight, "--wait", "0", "--", "true")
            self.assertEqual(blocked.returncode, 75)
        waiter, c = self.holder("both", 2)
        a.unlink()
        self.assertEqual(first.wait(timeout=10), 0)
        timeout = self.run_heavy("--slots", "2", "--wait", "1", "--", "true")
        self.assertEqual(timeout.returncode, 75)
        self.assertIn("retry later (exit 75)", timeout.stderr)
        self.assertFalse(c.exists())
        b.unlink()
        self.assertEqual(second.wait(timeout=10), 0)
        self.ready(c)
        c.unlink()
        self.assertEqual(waiter.wait(timeout=10), 0)

    def test_killed_holder_frees_slots(self):
        holder, marker = self.holder("holder", 2)
        self.ready(marker)
        holder.kill()
        holder.wait(timeout=10)
        self.assertEqual(self.run_heavy("--slots", "2", "--wait", "1", "--", "true").returncode, 0)

    def test_weight_inference(self):
        for args, expected in [
            (["pnpm", "--filter", "@breeze/api", "typecheck"], 4),
            (["sh", "-c", "cd apps/api && npx tsc --noEmit"], 4),
            (["pnpm", "vitest", "run"], 2),
            (["echo", "hi"], 1),
        ]:
            self.assertEqual(self.run_heavy("--infer", "--", *args).stdout.strip(), str(expected))

    def test_full_pool_waiters(self):
        holder, marker = self.holder("partial", 1)
        self.ready(marker)
        one, a = self.holder("one", 2)
        two, b = self.holder("two", 2)
        marker.unlink()
        self.assertEqual(holder.wait(timeout=10), 0)
        for _ in range(2):
            deadline = time.monotonic() + 10
            while not (a.exists() or b.exists()) and time.monotonic() < deadline:
                time.sleep(.02)
            self.assertNotEqual(a.exists(), b.exists())
            (a if a.exists() else b).unlink()
        self.assertEqual(one.wait(timeout=10), 0)
        self.assertEqual(two.wait(timeout=10), 0)


if __name__ == "__main__":
    unittest.main()
