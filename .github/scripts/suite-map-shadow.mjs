// Measure the area fan-out of literal source registrations. This is independent
// of which integration suites run. No classifier output or skip list is written.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { loadSuiteMap, suiteOfTest, SUITE_MAP_PATH } from './integration-suites.mjs';
import { CLASSIFIER_KEYS, createIO, evaluateIf, selectionContext, workflowJobs } from './queue-selection.mjs';

const AREAS = new Set(['agent_code', 'web', 'portal', 'rust', 'addins', 'm365']);
const SHA = /^[0-9a-f]{40}$/;
const unchanged = reason => ({ reason, registrations: 0, areas: [], jobs: [] });

// Require every old line (including comments) in order. Only exact API source
// paths can be inserted, into suites with a changed integration test. A source
// can already exist on main. Lint still checks the whole map and import graph.
function registrations(before, after, paths) {
  const map = loadSuiteMap(before);
  const rules = new Map(loadSuiteMap(after).rules.map(rule => [rule.line, rule]));
  const tests = paths.filter(path => path.startsWith('apps/api/src/') && path.endsWith('.integration.test.ts'));
  const suites = new Set(tests.map(path => suiteOfTest(map, path)));
  const original = before.split('\n');
  const added = [];
  let i = 0;
  for (const [index, line] of after.split('\n').entries()) {
    if (line === original[i]) {
      i++;
      continue;
    }
    const rule = rules.get(index + 1);
    if (rule?.kind !== 'sources' || !suites.has(rule.suite) ||
        !/^apps\/api\/src\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.ts$/.test(rule.glob) ||
        /(?:\.test|\.spec|\.d)\.ts$/.test(rule.glob)) return [];
    added.push(rule.glob);
  }
  return i === original.length ? added : [];
}

// Reuse the workflow's conditions, including cross-area reads. Count job IDs
// before matrix expansion, without assuming any reuse from the thin queue.
function compare(io, paths, event, observed, count) {
  // The map sets all area flags. Equal flags alone cannot detect a web
  // path present in the PR list but already merged into the base.
  const pr = event === 'pull_request';
  if (pr && observed !== undefined) {
    const sorted = paths.map(path => Buffer.from(path)).sort(Buffer.compare);
    const hash = createHash('sha256');
    for (const path of sorted) hash.update(path).update('\n');
    if (hash.digest('hex') !== observed?.suite_map_paths_sha256) return unchanged('paths_mismatch');
  }
  const workflow = io.read('.github/workflows/ci.yml');
  const { classify } = selectionContext(io, workflow);
  const full = classify(paths, pr);
  const candidate = classify(paths.filter(p => p !== SUITE_MAP_PATH), pr);
  // Compare the baseline with the actual classifier outputs on both events.
  if (observed !== undefined && (!observed || observed.thin_skip || CLASSIFIER_KEYS.some(k => (observed[k] ?? '') !== full[k]))) {
    return unchanged('baseline_mismatch');
  }
  const areas = CLASSIFIER_KEYS.filter(k => full[k] !== candidate[k]);
  if (['code', 'app', 'api', 'integration'].some(k => candidate[k] !== 'true') ||
      areas.some(k => !AREAS.has(k) || full[k] !== 'true' || candidate[k] !== 'false')) {
    return unchanged('protected_change');
  }
  const jobs = [];
  for (const [id, { condition }] of Object.entries(workflowJobs(workflow))) {
    if (condition?.includes('needs.changes.outputs.') && evaluateIf(condition, full) && !evaluateIf(condition, candidate)) {
      jobs.push(id);
    }
  }
  return { reason: jobs.length ? 'candidate' : 'same_jobs', registrations: count, areas, jobs: jobs.sort() };
}

export function report({ event, base, head, observed, io = createIO() }) {
  try {
    if (!['pull_request', 'merge_group'].includes(event) || !SHA.test(base) || !(head === 'HEAD' || SHA.test(head))) {
      return unchanged('invalid_input');
    }
    // Two depth-one trees, no merge base or extra fetch required. With rename
    // detection off, moving a path produces a deletion, which disqualifies it.
    const raw = io.git(['diff', '--raw', '-z', '--no-renames', '--no-abbrev', base, head, '--']);
    const fields = raw.split('\0');
    const changes = new Map();
    if (fields.pop() !== '' || fields.length % 2) return unchanged('unsafe_diff');
    for (let i = 0; i < fields.length; i += 2) changes.set(fields[i + 1], fields[i]);
    if (!changes.has(SUITE_MAP_PATH)) return unchanged('no_map_change');
    if (!changes.get(SUITE_MAP_PATH).startsWith(':100644 100644 ')) return unchanged('map_replaced');
    for (const [path, status] of changes) {
      const [from, to, , , kind] = status.split(' ');
      if (to !== '100644' || !((from === ':100644' && kind === 'M') || (from === ':000000' && kind === 'A'))) {
        return unchanged('unsafe_diff');
      }
      if (path !== SUITE_MAP_PATH && !/^(?:apps\/(?:api|web|portal)\/src\/|docs\/|apps\/docs\/)[^\x00-\x1f\x7f]+$/.test(path)) {
        return unchanged('other_input');
      }
    }
    const paths = [...changes.keys()];
    const added = registrations(io.git(['show', base + ':' + SUITE_MAP_PATH]),
      io.git(['show', head + ':' + SUITE_MAP_PATH]), paths);
    if (!added.length) return unchanged('not_registration');
    const files = io.git(['ls-tree', '-z', head, '--', ...new Set(added)]).split('\0');
    const sources = new Set(files.filter(row => row.startsWith('100644 blob ')).map(row => row.split('\t')[1]));
    if (!added.every(path => sources.has(path))) return unchanged('missing_source');
    return compare(io, paths, event, observed === undefined ? undefined : JSON.parse(observed), added.length);
  } catch {
    // Never log arbitrary file names, map contents or child-process errors.
    return unchanged('unavailable');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [event, base, head] = process.argv.slice(2);
  const result = report({ event, base, head, observed: process.env.SUITE_MAP_OBSERVED });
  console.log(`suite-map-shadow: reason=${result.reason} registrations=${result.registrations} areas=${result.areas.join(',') || '-'} would_skip=${result.jobs.join(',') || '-'}`);
}
