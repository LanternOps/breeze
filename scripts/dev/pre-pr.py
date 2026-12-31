"""Run the Lint Node contracts and static checks for changed workspace packages."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
from threading import Lock


ROOT = Path(__file__).resolve().parents[2]
HEAVY = ROOT / "scripts/dev/heavy"
NODE_MODULES = ROOT / "node_modules"
REPORT_LOCK = Lock()
CONTRACTS = [
    ".github/scripts/check-workflow-security.test.mjs",
    ".github/scripts/hide-lure-comments.test.mjs",
    ".github/scripts/ci-area-gating.test.mjs",
    ".github/scripts/ci-build-reuse.test.mjs",
    ".github/scripts/ci-cache-policy.test.mjs",
    ".github/scripts/ci-gate.test.mjs",
    ".github/scripts/ci-policy.test.mjs",
    ".github/scripts/ci-pr-selection.test.mjs",
    ".github/scripts/classify-pr-paths.test.mjs",
    ".github/scripts/docs-automation-retirement.test.mjs",
    ".github/scripts/fixable-findings.test.mjs",
    ".github/scripts/flaky-ledger.test.mjs",
    ".github/scripts/integration-suites.test.mjs",
    ".github/scripts/mobile-lockfile-closure.test.mjs",
    ".github/scripts/mobile-native-ci.test.mjs",
    ".github/scripts/new-findings.test.mjs",
    ".github/scripts/postgres-compat.test.mjs",
    ".github/scripts/pre-pr.test.mjs",
    ".github/scripts/prepare-ci-apt-sources.test.mjs",
    ".github/scripts/prepare-integration.test.mjs",
    ".github/scripts/queue-selection.test.mjs",
    ".github/scripts/related-tests.test.mjs",
    ".github/scripts/retry-shard.test.mjs",
    ".github/scripts/run-reader-tests.test.mjs",
    ".github/scripts/security-audit-compare.test.mjs",
    ".github/scripts/shard-partition.test.mjs",
    ".github/scripts/tauri-apt.test.mjs",
    ".github/scripts/suite-map-shadow.test.mjs",
    ".github/scripts/test-timings.test.mjs",
    ".github/scripts/update-community-readme.test.mjs",
    "agent/installer/macos/os-floor.test.mjs",
    "scripts/agents/build-agents-md.test.mjs",
    "scripts/check-db-connection-budget.test.mjs",
    "scripts/check-tauri-versions.test.mjs",
    "scripts/ci-shepherd/*.test.mjs",
    "scripts/eslint/no-direct-sqlstate.test.mjs",
    "scripts/patch-advisory-feed/*.test.mjs",
    "scripts/prod/caddy-route-parity.test.mjs",
    "scripts/prod/multi-api-roll.test.mjs",
    "scripts/release/attest-macos-pkg.test.mjs",
    "scripts/release/macho-min-os.test.mjs",
    "scripts/release/package-viewer-windows-updater.test.mjs",
    "scripts/release/tauri-wix-file-refs.test.mjs",
    "scripts/security/check-env-example-version-pin.test.mjs",
    "scripts/security/pin-github-actions.test.mjs",
]
# These take minutes alone and time out when they share the machine with the pool.
SERIAL_CONTRACTS = [
    ".github/scripts/ci-gate.test.mjs",
    ".github/scripts/ci-area-gating.test.mjs",
]


def output(*args):
    return subprocess.check_output(args, cwd=ROOT, text=True)


def merge_base():
    # A fork's own main lags. Its upstream's main, when fetched, is the closer base.
    upstream = output("git", "for-each-ref", "--format=%(refname)", "refs/remotes/upstream/main").split()
    return output("git", "merge-base", "HEAD", "origin/main", *upstream).strip()


def changed_paths():
    tracked = output("git", "diff", "--no-renames", "--name-only", "-z", merge_base())
    new = output("git", "ls-files", "--others", "--exclude-standard", "-z")
    return set((tracked + new).split("\0")) - {""}


def typecheck_packages(paths, packages):
    # CI's Type Check job always checks these consumers on packages/** changes.
    selected = {"apps/api", "apps/web", "packages/shared"} if any(
        path.startswith("packages/") for path in paths) else set()
    for package in packages:
        relative = Path(package["path"]).relative_to(ROOT).as_posix()
        if relative in selected or any(path.startswith(relative + "/") for path in paths):
            yield package


def lint_files(directory, paths):
    # Match packages whose CI lint command scans src. Invoking the script
    # with extra filenames would still lint the entire source tree.
    prefix = directory.relative_to(ROOT).as_posix() + "/"
    files = []
    for path in sorted(paths):
        if not path.startswith(prefix + "src/") or not path.endswith((".ts", ".tsx", ".js", ".mjs", ".cjs")):
            continue
        source = ROOT / path
        if source.is_file() and source.resolve() == source:
            files.append(path[len(prefix):])
    if files:
        manifest = json.loads((directory / "package.json").read_text())
        if manifest.get("scripts", {}).get("lint") == "eslint src":
            return files
    return []


def typecheck(package):
    directory = Path(package["path"])
    manifest = json.loads((directory / "package.json").read_text())
    if directory == ROOT / "apps/api":
        return ["pnpm", "exec", "tsc", "--build", "tsconfig.tests.json"]
    if "typecheck" in manifest.get("scripts", {}):
        return ["pnpm", "run", "typecheck"]
    if "astro" in manifest.get("dependencies", {}):
        return ["pnpm", "exec", "astro", "check"]
    if (directory / "tsconfig.json").exists():
        return ["pnpm", "exec", "tsc", "--noEmit"]
    return None


def typecheck_env():
    env = os.environ.copy()
    options = env.get("NODE_OPTIONS", "")
    tokens = shlex.split(options)
    heap = 0
    for index, token in enumerate(tokens):
        flag, separator, size = token.partition("=")
        if flag.replace("_", "-") == "--max-old-space-size":
            if not separator and index + 1 < len(tokens):
                size = tokens[index + 1]
            if size.isdecimal():
                heap = int(size)
    if heap < 14336:
        # Node uses the last value. Preserve quoting and unrelated caller options.
        env["NODE_OPTIONS"] = (options + " --max-old-space-size=14336").strip()
    return env


def check(label, cwd, args, env=None):
    result = subprocess.run([HEAVY, "--", *args], cwd=cwd, env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    with REPORT_LOCK:
        if result.returncode:
            sys.stdout.buffer.write(result.stdout)
            sys.stdout.buffer.flush()
        print(f"{'FAIL' if result.returncode else 'PASS'} {label}", flush=True)
    return result.returncode == 0


def check_contract(contract):
    return check(contract, ROOT, ["node", "--test", "--test-timeout=300000", contract])


def main():
    contracts = []
    for pattern in CONTRACTS:
        matches = sorted(path.relative_to(ROOT).as_posix() for path in ROOT.glob(pattern))
        contracts.extend(matches or [pattern])  # A stale entry must fail the check.
    if sys.argv[1:] == ["--list-contracts"]:
        print("\n".join(contracts))
        return 0
    if not NODE_MODULES.is_dir():
        print("node_modules is missing; run pnpm install --frozen-lockfile", file=sys.stderr)
        return 2

    if sys.platform == "darwin":
        try:
            git = subprocess.check_output(["xcrun", "--find", "git"], text=True,
                                          stderr=subprocess.DEVNULL).strip()
        except (OSError, subprocess.CalledProcessError):
            pass
        else:
            if git:
                os.environ["PATH"] = str(Path(git).parent) + os.pathsep + os.environ.get("PATH", os.defpath)

    try:
        jobs = int(os.environ.get("PRE_PR_JOBS", "4"))
        if jobs < 1:
            raise ValueError
    except ValueError:
        print("PRE_PR_JOBS must be a positive integer", file=sys.stderr)
        return 2

    paths = changed_paths()
    packages = json.loads(output("pnpm", "-r", "list", "--depth", "-1", "--json"))
    results = []
    skipped = 0
    warnings = []
    selected = list(typecheck_packages(paths, packages))
    for package in selected:
        directory = Path(package["path"])
        files = lint_files(directory, paths)
        # Bound argument size for large renames. An empty file list would
        # make ESLint scan the package, so never invoke it without a batch.
        for start in range(0, len(files), 256):
            results.append(check(f"eslint {package['name']}", directory,
                                 ["pnpm", "exec", "eslint", "--", *files[start:start + 256]]))
    with ThreadPoolExecutor(max_workers=jobs) as pool:
        results.extend(pool.map(check_contract, [c for c in contracts if c not in SERIAL_CONTRACTS]))
    results.extend(check_contract(c) for c in contracts if c in SERIAL_CONTRACTS)
    for package in selected:
        directory = Path(package["path"])
        args = typecheck(package)
        if args:
            results.append(check(f"typecheck {package['name']}", directory, args, typecheck_env()))
        else:
            skipped += 1
            print(f"SKIP {package['name']} has no TypeScript configuration")
    if any(path.startswith("agent/") for path in paths):
        if shutil.which("golangci-lint"):
            results.append(check("golangci-lint", ROOT / "agent",
                                 ["golangci-lint", "run", f"--new-from-rev={merge_base()}", "./..."]))
        else:
            skipped += 1
            warnings.append("WARN: Go lint NOT RUN (golangci-lint not installed); CI will run it")
    print(f"Summary: {results.count(True)} passed, {results.count(False)} failed, {skipped} skipped")
    for warning in warnings:
        print(warning)
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
