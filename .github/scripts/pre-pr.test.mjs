import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';

// Exact leaves. Package scripts, local actions and shell invocations are expanded first.
const nonTestCommands = new Set([
  'pnpm install --frozen-lockfile',
  'oxlint apps/api/src apps/web/src apps/portal/src apps/m365-graph-read-executor/src apps/m365-graph-actions-executor/src apps/m365-communications-executor/src packages/shared/src ee/workspace/src',
  'node scripts/check-tauri-versions.mjs',
  'node .github/scripts/check-workflow-security.mjs',
  'echo "store=$(pnpm store path --silent)" >> "$GITHUB_OUTPUT"',
  `if [ -e docker-compose.override.yml ]; then
  echo "docker-compose.override.yml must not be tracked or present in CI; Compose auto-loads it for production defaults."
  exit 1
fi`,
]);

// These suites use other runners. Limit each exception to its actual arguments and cwd.
const otherSuites = new Map([
  ['python3 scripts/dev/test_heavy.py', '.'],
  ['python3 scripts/dev/test_pre_pr.py', '.'],
  ['vitest run --root ../.. scripts/dev', 'apps/api'],
]);

// These existing Compose/setup guards use arbitrary bash (including eval and generated
// scripts). Only their reviewed bodies are leaves. Changes go through the resolver.
const reviewedShell = new Map([
  ['scripts/check-guided-setup-compose-files.sh', '2b40ada873c1c09aa6e294a3bd9327aeaa2369a06a374525db2ad28827c517a6'],
  ['scripts/check-guided-setup-compose-rewrites.sh', '9185b3c04de96b0f483c5064b091cfadb9ef85f91bbe1b62736517e1a42a3150'],
  ['scripts/check-guided-setup-default-project.sh', '36a63f0adc109df95bffa058f6f4b7498a8e07f6617556be1e7a06cc4771c85c'],
  ['scripts/check-selfhost-db-urls.sh', 'eae5ca738bebc4a147186cba2a2935ce5273fce6a644ef3935d3136d2788049f'],
  ['scripts/check-guided-setup-env-roundtrip.sh', 'b8801548914f85af1e990ea5191c408c987be1442a7c04f44ae2138d9c1a76a5'],
  ['scripts/check-guided-setup-key-id.sh', '63281d98ca5e4f3ee530db5a5b74766d8de20deace7c4b3df9e1f191126a6a14'],
  ['scripts/check-guided-setup-local-certs-backfill.sh', 'bc66848a30fbc6f5c54bf4074d0cac2fd4ee9bc7774a0f7de6d94bd5aa52cbeb'],
  ['scripts/check-guided-setup-placeholders.sh', '7ee2de94a1b06c91f7fcf04a9b5bf19195dd3230831fa3e36966cc3bb5c39b5d'],
  ['scripts/check-guided-setup-systemd-unit.sh', '0544751764115f8b8c4282a2e40a797540584be646dd5f0fa2521cf0f0f0c82c'],
  ['scripts/check-guided-setup-signed-image-floor.sh', '1ec653bf1220a44d3c60894deb21ab5a938ad9c025c9bd22280faffa2aec0da6'],
  ['scripts/check-guided-setup-upgrade.sh', '92a02965efc6622b934a33e83922cf5a7fe3b0de19366bf0a10b4ed42bf2ebbb'],
  ['scripts/check-caddyfile-local-certs.sh', '5bdc5a3388e4b3d842dbfd4332a595536d9c2c5cb61e40cfe94ca9aec7c0e6a8'],
  ['scripts/check-tunnel-site-routing.sh', 'e4a6d0e158e5ee1082c13d09197279c09fb9225115cb7160a14d606880a0a397'],
  ['scripts/check-api-slot-routing.sh', '7a8a4927ccc1a500be1d185600fb20047f4055f6e80cb99e6d139373760c9111'],
  ['scripts/security/check-env-example-version-pin.sh', '9e6564206b07061b183d236130c13ee3b0266f11950f334e6b2518b46666e2a8'],
]);

function collectContracts(steps, { packages, readAction, readScript }) {
  const contracts = [];
  function visitSteps(steps, depth) {
    assert.ok(depth < 40, 'recursive Lint action');
    for (const step of steps) {
      if (step.run !== undefined) {
        assert.ok(!step.shell || ['bash', 'sh'].includes(step.shell), `unsupported Lint shell: ${step.shell}`);
        visit(step.run, step['working-directory'] ?? '.', depth);
      } else if (step.uses?.startsWith('./')) {
        visitSteps(readAction(join(step.uses)), depth + 1);
      } else {
        assert.match(step.uses ?? '', /^[\w.-]+\/[\w./-]+@[\da-f]{40}$/, 'expected a pinned remote action');
      }
    }
  }

  function visit(source, cwd, depth) {
    assert.ok(depth < 40, 'recursive Lint command');
    const block = source.trim();
    if (cwd === '.' && nonTestCommands.has(block)) return;
    for (const line of block.replaceAll(/\\\n/g, ' ').split('\n')) {
      if (!line.trim() || line.trimStart().startsWith('#')) continue;
      for (const command of line.split(/&&|\|\||;/).map(part => part.trim())) {
        if (cwd === '.' && nonTestCommands.has(command) || otherSuites.get(command) === cwd) continue;
        // Only static words are interpreted. Quotes, substitutions, pipelines, etc.
        // require an explicit decision rather than silently losing their commands.
        assert.match(command, /^[\w./:@=* -]+$/, `unsupported Lint command: ${command}`);
        const [program, ...args] = command.split(/\s+/);
        if (program === 'node' && args.includes('--test')) {
          const paths = nodeTestPaths(args);
          contracts.push(...paths.map(path => join(cwd, path)));
        } else if (program === 'pnpm' || program === 'npm') {
          visitPackage(program, args, cwd, depth + 1);
        } else if ((['bash', 'sh'].includes(program) && args.length === 1 && args[0].endsWith('.sh'))
            || (program.startsWith('./') && program.endsWith('.sh') && !args.length)) {
          const path = join(cwd, args[0] ?? program);
          const body = readScript(path);
          if (createHash('sha256').update(body).digest('hex') !== reviewedShell.get(path)) {
            visit(body, cwd, depth + 1);
          }
        } else {
          assert.fail(`unsupported Lint command: ${command}`);
        }
      }
    }
  }

  function visitPackage(program, args, cwd, depth) {
    let pkg = packages.find(pkg => pkg.dir === cwd);
    let selected = false;
    while (args[0]?.startsWith('-')) {
      const arg = args.shift();
      const [flag, inline] = arg.split(/=(.*)/s);
      if (['-s', '--silent'].includes(arg)) continue;
      if (flag === '--reporter') {
        const value = inline ?? args.shift();
        assert.ok(['append-only', 'default', 'ndjson', 'silent'].includes(value),
          `unsupported Lint package reporter: ${value}`);
        continue;
      }
      assert.ok(!selected, 'multiple Lint workspace selectors need explicit resolution');
      selected = true;
      if (['-w', '--workspace-root'].includes(arg)) {
        pkg = packages.find(pkg => pkg.dir === '.');
      } else if (['--filter', '-F', '--dir', '-C'].includes(flag)) {
        const value = inline ?? args.shift();
        assert.ok(value && !value.startsWith('-'), `expected Lint package value for ${flag}`);
        pkg = packages.find(pkg => ['--filter', '-F'].includes(flag)
          ? pkg.name === value : pkg.dir === join(cwd, value));
      } else assert.fail(`unsupported Lint package flag: ${arg}`);
    }
    assert.ok(pkg, 'unknown Lint workspace selection');
    if (args[0] === 'exec') {
      visit(args.slice(1).join(' '), pkg.dir, depth);
      return;
    }
    if (args[0] === 'run') args.shift();
    else assert.equal(program, 'pnpm', 'expected npm run');
    const [name, ...rest] = args;
    assert.ok(Object.hasOwn(pkg.scripts, name), `unknown Lint package script: ${pkg.name} ${name}`);
    if (Object.hasOwn(pkg.scripts, `pre${name}`)) visit(pkg.scripts[`pre${name}`], pkg.dir, depth);
    visit([pkg.scripts[name], ...rest].join(' '), pkg.dir, depth);
    if (Object.hasOwn(pkg.scripts, `post${name}`)) visit(pkg.scripts[`post${name}`], pkg.dir, depth);
  }

  visitSteps(steps, 0);
  return contracts;
}

function nodeTestPaths(args) {
  const optionsWithValues = new Set([
    '--import', '--require', '-r', '--loader', '--experimental-loader', '--conditions',
    '--test-timeout', '--test-concurrency', '--test-name-pattern', '--test-reporter',
    '--test-reporter-destination', '--test-shard',
  ]);
  let testMode = false;
  let i = 0;
  while (args[i]?.startsWith('-')) {
    const flag = args[i++];
    if (flag === '--') break;
    if (flag === '--test') testMode = true;
    if (optionsWithValues.has(flag)) i++;
  }
  assert.ok(testMode, 'expected node --test before file arguments');
  assert.ok(i < args.length, 'a node --test step needs explicit contract paths');
  return args.slice(i);
}

// CI runs this before pnpm install. Use the system Ruby YAML parser, including for
// folded scalars and inline YAML, so workflow syntax cannot hide commands.
function yaml(path) {
  return JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e',
    'puts JSON.generate(YAML.safe_load(STDIN.read))'], { input: readFileSync(path), encoding: 'utf8' }));
}

function lintSteps(workflow) {
  const job = workflow.jobs.lint;
  assert.ok(job.steps.length);
  assert.ok(!workflow.defaults?.run && !job.defaults?.run, 'resolve Lint run defaults explicitly');
  return job.steps;
}

test('pre-pr covers every Node contract and resolves every real Lint step', () => {
  const steps = lintSteps(yaml('.github/workflows/ci.yml'));
  const manifests = ['package.json', ...yaml('pnpm-workspace.yaml').packages.flatMap(
    dir => globSync(`${dir}/package.json`))];
  const resolved = collectContracts(steps, {
    packages: manifests.map(path => ({ ...JSON.parse(readFileSync(path)), dir: dirname(path) })),
    readScript: path => readFileSync(path, 'utf8'),
    readAction: dir => {
      const path = ['action.yml', 'action.yaml'].map(name => join(dir, name)).find(existsSync);
      assert.ok(path, `missing Lint action: ${dir}`);
      const { runs } = yaml(path);
      assert.equal(runs.using, 'composite', `unsupported local Lint action: ${dir}`);
      return runs.steps;
    },
  });
  const planned = new Set(execFileSync('python3', ['scripts/dev/pre-pr.py', '--list-contracts'],
    { encoding: 'utf8' }).trim().split('\n'));
  for (const pattern of resolved) {
    const paths = globSync(pattern);
    assert.ok(paths.length, `unresolved Lint contract: ${pattern}`);
    for (const path of paths) assert.ok(planned.has(path), `missing pre-pr contract: ${path}`);
  }
});

const sample = {
  packages: [
    { dir: '.', name: 'root', scripts: { foo: 'node --test root.test.mjs' } },
    { dir: 'packages/x', name: 'x', scripts: { foo: 'node --test x.test.mjs' } },
  ],
  readScript: (path) => {
    assert.equal(path, 'x.sh');
    return '#!/bin/sh\nnpm run foo';
  },
  readAction: (path) => {
    assert.equal(path, '.github/actions/x');
    return [{ run: 'bash x.sh' }];
  },
};

for (const [run, expected] of [
  ['node --import tsx --test x.mjs', 'x.mjs'],
  ['node --experimental-test-coverage --test x.mjs', 'x.mjs'],
  ['pnpm --filter x run foo', 'packages/x/x.test.mjs'],
  ['pnpm -w run foo', 'root.test.mjs'],
  ['pnpm --filter=x foo', 'packages/x/x.test.mjs'],
  ['pnpm -w exec node --test x.mjs', 'x.mjs'],
  ['npm run foo', 'root.test.mjs'],
  ['bash x.sh', 'root.test.mjs'],
  ['./x.sh', 'root.test.mjs'],
  ['sh x.sh', 'root.test.mjs'],
]) {
  test(`resolves ${run}`, () => {
    assert.deepEqual(collectContracts([{ run }], sample), [expected]);
  });
}

test('follows local composite actions', () => {
  assert.deepEqual(collectContracts([{ uses: './.github/actions/x' }], sample), ['root.test.mjs']);
});

test('unrecognized Lint runners fail closed, including inside scripts and actions', () => {
  const unknown = 'new-runner tests';
  for (const step of [{ run: unknown }, { run: 'bash x.sh' }, { uses: './action' }]) {
    assert.throws(() => collectContracts([step], {
      ...sample, readScript: () => unknown, readAction: () => [{ run: unknown }],
    }), /unsupported Lint command: new-runner tests/);
  }
});

test('skips pnpm output flags and refuses ambiguous workspace selections', () => {
  assert.deepEqual(collectContracts([{ run: 'pnpm --reporter append-only --silent -w run foo' }], sample),
    ['root.test.mjs']);
  assert.throws(() => collectContracts([{ run: 'pnpm --filter x --filter root run foo' }], sample),
    /multiple Lint workspace selectors/);
});

test('resolves npm run lifecycle scripts alongside the named script', () => {
  const packages = [{ dir: '.', name: 'root', scripts: {
    prefoo: 'node --test before.mjs', foo: 'node --test main.mjs', postfoo: 'node --test after.mjs',
  } }];
  assert.deepEqual(collectContracts([{ run: 'npm run foo' }], { ...sample, packages }),
    ['before.mjs', 'main.mjs', 'after.mjs']);
});

test('rejects invalid or unconsumed package flag values', () => {
  for (const flags of ['-w=x', '--filter=x=other', '--filter --silent', '--reporter', '--silent=x']) {
    assert.throws(() => collectContracts([{ run: `pnpm ${flags} run foo` }], sample),
      /unsupported Lint package|unknown Lint workspace|expected Lint package/);
  }
});

test('workflow and job run defaults require explicit resolution', () => {
  const defaults = { run: { 'working-directory': 'packages/x' } };
  const job = { steps: [{ run: 'npm run foo' }] };
  for (const workflow of [{ defaults, jobs: { lint: job } }, { jobs: { lint: { ...job, defaults } } }]) {
    assert.throws(() => lintSteps(workflow), /resolve Lint run defaults explicitly/);
  }
});
