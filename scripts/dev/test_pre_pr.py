"""Check pre-pr selection and reporting without launching the heavy tools."""
from contextlib import redirect_stdout
from importlib.util import module_from_spec, spec_from_file_location
from io import StringIO
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch


sys.dont_write_bytecode = True
spec = spec_from_file_location("pre_pr", Path(__file__).with_name("pre-pr.py"))
pre_pr = module_from_spec(spec)
spec.loader.exec_module(pre_pr)

PACKAGES = [
    {"path": str(pre_pr.ROOT / path), "name": path}
    for path in ("packages/extension-sdk", "packages/shared", "apps/api", "apps/web", "apps/portal")
]


class PrePrTests(unittest.TestCase):
    def test_typecheck_selection(self):
        for paths, expected in [
            (["packages/extension-sdk/src/index.ts", "apps/api/src/index.ts"],
             ["packages/extension-sdk", "packages/shared", "apps/api", "apps/web"]),
            (["packages/shared/package.json"], ["packages/shared", "apps/api", "apps/web"]),
            (["apps/portal/package.json"], ["apps/portal"]),
            (["docs/testing.md"], []),
        ]:
            with self.subTest(paths=paths):
                packages = pre_pr.typecheck_packages(paths, PACKAGES)
                self.assertEqual([p["name"] for p in packages], expected)

    def test_changed_paths_in_a_fork(self):
        with TemporaryDirectory() as tmp, patch.object(pre_pr, "ROOT", Path(tmp)), \
             patch.dict(os.environ, {"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull}):
            def git(*args):
                subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *args],
                               cwd=tmp, check=True, stdout=subprocess.DEVNULL)

            def commit(name):
                (Path(tmp) / name).touch()
                git("add", name)
                git("commit", "-m", name)

            git("init", "-q")
            commit("shared.ts")
            git("update-ref", "refs/remotes/origin/main", "HEAD")
            commit("merged-upstream.ts")
            commit("mine.ts")
            self.assertEqual(pre_pr.changed_paths(), {"merged-upstream.ts", "mine.ts"})
            git("update-ref", "refs/remotes/upstream/main", "HEAD~1")
            self.assertEqual(pre_pr.changed_paths(), {"mine.ts"})

    def run_main(self, paths, expected=0):
        with patch.object(pre_pr, "changed_paths", return_value=paths), \
             patch.object(pre_pr, "output", return_value=json.dumps(PACKAGES)), \
             patch.object(pre_pr, "CONTRACTS", []), \
             patch.object(pre_pr, "NODE_MODULES", pre_pr.ROOT), \
             patch.object(sys, "platform", "linux"), \
             redirect_stdout(StringIO()) as log:
            self.assertEqual(pre_pr.main(), expected)
        return log.getvalue().splitlines()

    def test_lint_selection(self):
        with TemporaryDirectory() as tmp, patch.object(pre_pr, "ROOT", Path(tmp).resolve()):
            directory = pre_pr.ROOT / "apps/example"
            src = directory / "src"
            src.mkdir(parents=True)
            for name in ["route.test.ts", "page [id].tsx", "script.js", "data.json"]:
                (src / name).touch()
            (src / "link.ts").symlink_to(src / "route.test.ts")
            (directory / "config.ts").touch()
            manifest = directory / "package.json"
            manifest.write_text('{"scripts":{"lint":"eslint src"}}')
            paths = {p.relative_to(pre_pr.ROOT).as_posix() for p in directory.rglob("*")}
            paths.update(["apps/example/src/deleted.ts", "apps/other/src/route.ts"])
            self.assertEqual(pre_pr.lint_files(directory, paths),
                             ["src/page [id].tsx", "src/route.test.ts", "src/script.js"])
            manifest.write_text('{"scripts":{"lint":"custom-lint"}}')
            self.assertEqual(pre_pr.lint_files(directory, paths), [])

    def test_changed_file_lint_fails_the_run_without_skipping_typecheck(self):
        with patch.object(pre_pr, "check", side_effect=[False, True]) as check:
            self.run_main(["apps/api/src/index.ts"], expected=1)
        lint, types = check.call_args_list
        self.assertEqual(lint.args, ("eslint apps/api", pre_pr.ROOT / "apps/api",
                                     ["pnpm", "exec", "eslint", "--", "src/index.ts"]))
        self.assertEqual(types.args[0], "typecheck apps/api")

    def test_lint_batches_cover_large_renames_once(self):
        files = [f"src/test {i}.ts" for i in range(257)]
        with patch.object(pre_pr, "lint_files", return_value=files), \
             patch.object(pre_pr, "check", return_value=True) as check:
            self.run_main(["apps/api/src/index.ts"])
        batches = [call.args[2][4:] for call in check.call_args_list if call.args[0].startswith("eslint ")]
        self.assertEqual(batches, [files[:256], files[256:]])

    def test_heap_for_each_typecheck(self):
        for options, heap in [("", 14336), ("--trace-warnings --max-old-space-size=2048", 14336),
                              ("--trace-warnings --max-old-space-size=16384", 16384)]:
            with self.subTest(options=options), \
                 patch.dict(pre_pr.os.environ, NODE_OPTIONS=options), \
                 patch.object(pre_pr.subprocess, "run") as run:
                run.return_value.returncode = 0
                self.run_main(["packages/shared/package.json", "apps/api/package.json", "apps/web/package.json"])
                self.assertEqual(run.call_count, 3)
                for call in run.call_args_list:
                    self.assertEqual(call.args[0][:2], [pre_pr.HEAVY, "--"])
                    actual = call.kwargs["env"]["NODE_OPTIONS"].split()
                    self.assertIn(f"--max-old-space-size={heap}", actual)
                    if options:
                        self.assertIn("--trace-warnings", actual)

    def test_missing_go_lint_reported_after_summary(self):
        with patch.object(pre_pr.shutil, "which", return_value=None):
            lines = self.run_main(["agent/main.go"])
        self.assertIn("1 skipped", lines[-2])
        self.assertEqual(lines[-1], "WARN: Go lint NOT RUN (golangci-lint not installed); CI will run it")

    def test_long_contracts_run_after_the_pool(self):
        calls = []
        contracts = [".github/scripts/ci-gate.test.mjs", ".github/scripts/ci-policy.test.mjs",
                     ".github/scripts/ci-area-gating.test.mjs", ".github/scripts/flaky-ledger.test.mjs"]
        with patch.object(pre_pr, "CONTRACTS", contracts), \
             patch.object(pre_pr, "check_contract", side_effect=lambda c: calls.append(c) or True), \
             patch.object(pre_pr, "ThreadPoolExecutor") as pool, \
             patch.object(pre_pr, "changed_paths", return_value=[]), \
             patch.object(pre_pr, "output", return_value="[]"), \
             patch.object(pre_pr, "NODE_MODULES", pre_pr.ROOT), \
             redirect_stdout(StringIO()):
            pool.return_value.__enter__.return_value.map = lambda f, items: [f(i) for i in items]
            self.assertEqual(pre_pr.main(), 0)
        self.assertEqual(calls, [contracts[1], contracts[3], contracts[0], contracts[2]])
        self.assertTrue(set(pre_pr.SERIAL_CONTRACTS) <= set(pre_pr.CONTRACTS))

    def test_missing_install_stops_with_one_line(self):
        with patch.object(pre_pr, "NODE_MODULES", pre_pr.ROOT / "missing-node_modules"), \
             patch.object(pre_pr, "output") as output, \
             redirect_stdout(StringIO()) as log, \
             patch.object(sys, "stderr", StringIO()) as err:
            self.assertEqual(pre_pr.main(), 2)
        output.assert_not_called()
        self.assertEqual(log.getvalue(), "")
        self.assertEqual(err.getvalue(), "node_modules is missing; run pnpm install --frozen-lockfile\n")


if __name__ == "__main__":
    unittest.main()
