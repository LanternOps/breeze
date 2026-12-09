"""Check pre-pr selection and reporting without launching the heavy tools."""
from contextlib import redirect_stdout
from importlib.util import module_from_spec, spec_from_file_location
from io import StringIO
import json
from pathlib import Path
import sys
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

    def run_main(self, paths):
        with patch.object(pre_pr, "changed_paths", return_value=paths), \
             patch.object(pre_pr, "output", return_value=json.dumps(PACKAGES)), \
             patch.object(pre_pr, "CONTRACTS", []), \
             patch.object(sys, "platform", "linux"), \
             redirect_stdout(StringIO()) as log:
            self.assertEqual(pre_pr.main(), 0)
        return log.getvalue().splitlines()

    def test_heap_for_each_typecheck(self):
        for options, heap in [("", 12288), ("--trace-warnings --max-old-space-size=2048", 12288),
                              ("--trace-warnings --max-old-space-size=16384", 16384)]:
            with self.subTest(options=options), \
                 patch.dict(pre_pr.os.environ, NODE_OPTIONS=options), \
                 patch.object(pre_pr.subprocess, "run") as run:
                run.return_value.returncode = 0
                self.run_main(["packages/shared/src/index.ts", "apps/api/src/a.ts", "apps/web/src/a.ts"])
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


if __name__ == "__main__":
    unittest.main()
