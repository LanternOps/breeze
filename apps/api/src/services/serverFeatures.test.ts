import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  features: [] as string[],
  instances: vi.fn(),
  getRedis: vi.fn(),
  getBullMQConnection: vi.fn(),
  getWorkers: vi.fn(),
  queuesBuilt: [] as string[],
  queuesClosed: [] as string[],
  redis: { eval: vi.fn(), del: vi.fn() },
}));

vi.mock('./serverFeatureNames', async (importOriginal) => ({
  ...await importOriginal<typeof import('./serverFeatureNames')>(),
  SERVER_FEATURES: state.features,
}));
vi.mock('./instanceRegistry', () => ({ listLiveInstances: state.instances }));
vi.mock('./redis', () => ({ getRedis: state.getRedis, getBullMQConnection: state.getBullMQConnection }));
vi.mock('bullmq', () => ({
  Queue: class {
    constructor(readonly name: string) { state.queuesBuilt.push(name); }
    on() { return this; }
    getWorkers() { return state.getWorkers(this.name); }
    async close() { state.queuesClosed.push(this.name); }
  },
}));

import { importClosure, parseRegistrySource, REGISTRY_FILE, relPath, resolveRelativeSpec, SRC_ROOT } from './workerClosure/closureGraph';
import {
  checkFeatureSupport,
  FEATURE_CHECK_DEADLINE_MS,
  FEATURE_QUEUES,
  featureNoteReady,
  noteFeature,
  noteFeatureSupport,
  readFeatureSupport,
  serverFeatureReady,
  workerFeatures,
  workerNameFor,
} from './serverFeatures';

const FEATURE = 'invented_feature';
const QUEUES = { atLeastOne: ['q-one', 'q-two'], ifAny: ['q-maybe'] };

const instance = (...features: string[]) => ({ instanceId: 'x', role: 'api', version: '1', startedAt: null, slot: null, features });
const worker = (part: string | null) => ({ name: 'q', rawname: `bull:cQ==${part === null ? '' : `:w:${part}`}` });
const NAMED = worker(`features:${FEATURE}`);
const UNNAMED = worker(null);
const never = () => new Promise<never>(() => {});

let workers: Record<string, unknown[]>;

beforeEach(() => {
  vi.clearAllMocks();
  state.features.length = 0;
  state.queuesBuilt.length = 0;
  state.queuesClosed.length = 0;
  workers = { 'q-one': [NAMED], 'q-two': [NAMED], 'q-maybe': [] };
  state.instances.mockImplementation(async () => [instance(FEATURE)]);
  state.getWorkers.mockImplementation(async (queue: string) => workers[queue]);
  state.getRedis.mockImplementation(() => state.redis);
  // A new connection for each test: the module keeps its queues per connection.
  const connection = { options: { db: 2 } };
  state.getBullMQConnection.mockImplementation(() => connection);
  state.redis.eval.mockImplementation(async () => 1);
  state.redis.del.mockImplementation(async () => 1);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('worker name', () => {
  it('is features:a,b without spaces, undefined with no feature', () => {
    expect(workerNameFor(['a', 'b'])).toBe('features:a,b');
    expect(workerNameFor([])).toBeUndefined();
  });

  it('is the list of this version', async () => {
    const { SERVER_FEATURES, featureWorkerName: realName } = await vi.importActual<typeof import('./serverFeatureNames')>('./serverFeatureNames');
    const list = SERVER_FEATURES as string[];
    const before = [...list];
    try {
      list.splice(0, list.length, 'one_feature', 'two_feature');
      expect(realName()).toBe('features:one_feature,two_feature');
    } finally {
      list.splice(0, list.length, ...before);
    }
  });

  it('reads the features from rawname, not from name', () => {
    expect(workerFeatures({ name: 'features:a', rawname: 'bull:cQ==:w:features:b,c' })).toEqual(['b', 'c']);
  });

  it('a client without a name part, or with another name, is an older process', () => {
    expect(workerFeatures({ name: 'q', rawname: 'bull:cQ==' })).toEqual([]);
    expect(workerFeatures({ name: 'q', rawname: 'bull:cQ==:w:other' })).toEqual([]);
    expect(workerFeatures({ name: 'q', rawname: 'bull:cQ==:w:features:' })).toEqual([]);
  });

  it('an entry without rawname is unreadable', async () => {
    expect(workerFeatures({ name: 'GCP does not support client list' })).toBeNull();
    workers['q-one'] = [{ name: 'GCP does not support client list' }];
    expect(await checkFeatureSupport(FEATURE, QUEUES)).toEqual({ ok: false, reason: 'unreadable' });
  });
});

describe('direct read', () => {
  const check = () => checkFeatureSupport(FEATURE, QUEUES);

  it('is ok when every process names the feature', async () => {
    workers['q-maybe'] = [NAMED, worker(`features:other,${FEATURE}`)];
    expect(await check()).toEqual({ ok: true });
  });

  it('no live API process is no_process', async () => {
    state.instances.mockResolvedValue([]);
    expect(await check()).toEqual({ ok: false, reason: 'no_process' });
  });

  it('one old API process beside two new ones is old_process', async () => {
    state.instances.mockResolvedValue([instance(FEATURE), instance(), instance('other', FEATURE)]);
    expect(await check()).toEqual({ ok: false, reason: 'old_process' });
  });

  it.each(['q-one', 'q-two', 'q-maybe'])('one unnamed worker beside a named one on %s is old_process', async (queue) => {
    workers[queue] = [NAMED, UNNAMED];
    expect(await check()).toEqual({ ok: false, reason: 'old_process' });
  });

  it('a name that only starts with the feature does not count', async () => {
    workers['q-one'] = [worker(`features:${FEATURE}_two`)];
    expect(await check()).toEqual({ ok: false, reason: 'old_process' });
  });

  it.each(['q-one', 'q-two'])('%s without a worker is no_worker', async (queue) => {
    workers[queue] = [];
    expect(await check()).toEqual({ ok: false, reason: 'no_worker' });
  });

  it('an old worker of another database number does not count', async () => {
    workers['q-one'] = [{ ...NAMED, db: '2' }, { ...UNNAMED, db: '3' }];
    expect(await check()).toEqual({ ok: true });
    workers['q-one'] = [{ ...NAMED, db: '2' }, { ...UNNAMED, db: '2' }];
    expect(await check()).toEqual({ ok: false, reason: 'old_process' });
  });

  it('a named worker of another database number does not hide no_worker', async () => {
    workers['q-one'] = [{ ...NAMED, db: '3' }];
    expect(await check()).toEqual({ ok: false, reason: 'no_worker' });
  });

  it.each([undefined, '', 'x'])('an entry whose db is %j counts', async (db) => {
    workers['q-one'] = [{ ...NAMED, db: '2' }, { ...UNNAMED, db }];
    expect(await check()).toEqual({ ok: false, reason: 'old_process' });
  });

  it('a queue of ifAny without workers is fine', async () => {
    workers['q-maybe'] = [];
    expect(await check()).toEqual({ ok: true });
  });

  it('a Redis error is unreadable and does not throw', async () => {
    const unreadable = { ok: false, reason: 'unreadable' };
    state.instances.mockRejectedValueOnce(new Error('down'));
    expect(await check()).toEqual(unreadable);
    state.getWorkers.mockRejectedValueOnce(new Error('NOPERM'));
    expect(await check()).toEqual(unreadable);
    state.getBullMQConnection.mockImplementationOnce(() => { throw new Error('not available'); });
    expect(await check()).toEqual(unreadable);
  });

  it('keeps one queue handle per connection, and drops the handle of a failed read', async () => {
    await check();
    await check();
    expect(state.queuesBuilt).toEqual(['q-one', 'q-two', 'q-maybe']);
    state.getWorkers.mockRejectedValueOnce(new Error('LOADING'));
    await check();
    expect(state.queuesClosed).toEqual(['q-one']);
    expect(await check()).toEqual({ ok: true });
    expect(state.queuesBuilt).toEqual(['q-one', 'q-two', 'q-maybe', 'q-one']);
  });

  it('reads of one queue that wait for Redis are asked once, and the next one asks again', async () => {
    let answer!: (list: unknown[]) => void;
    state.getWorkers.mockImplementation((queue: string) => (
      queue === 'q-one' ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve(workers[queue])
    ));
    const calls = () => state.getWorkers.mock.calls.filter(([queue]) => queue === 'q-one').length;
    const both = Promise.all([check(), check()]);
    await vi.waitFor(() => expect(answer).toBeDefined());
    answer([NAMED]);
    expect(await both).toEqual([{ ok: true }, { ok: true }]);
    expect(calls()).toBe(1);
    const next = check();
    await vi.waitFor(() => expect(calls()).toBe(2));
    answer([UNNAMED]);
    expect(await next).toEqual({ ok: false, reason: 'old_process' });
  });

  it.each([
    ['the registry', () => state.instances.mockImplementation(never)],
    ['a worker list', () => state.getWorkers.mockImplementation(never)],
  ])('%s that does not answer is unreadable after 3 seconds', async (_label, hang) => {
    vi.useFakeTimers();
    hang();
    expect(FEATURE_CHECK_DEADLINE_MS).toBe(3_000);
    let answer: unknown;
    void check().then((value) => { answer = value; });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toEqual({ ok: false, reason: 'unreadable' });
  });

  it('with an empty SERVER_FEATURES nothing is read from Redis', async () => {
    const actual = await vi.importActual<typeof import('./serverFeatureNames')>('./serverFeatureNames');
    expect(actual.workerNameFor([])).toBeUndefined();
    await noteFeatureSupport();
    expect(await readFeatureSupport('policy_window')).toEqual({ ok: false, reason: 'old_process' });
    expect(await serverFeatureReady('software_list_answers')).toEqual({ ok: false, reason: 'old_process' });
    for (const read of [state.getRedis, state.getBullMQConnection, state.instances]) expect(read).not.toHaveBeenCalled();
  });

  it('this build names it', async () => {
    const actual = await vi.importActual<typeof import('./serverFeatureNames')>('./serverFeatureNames');
    expect(actual.SERVER_FEATURES).toContain('software_list_answers');
    expect(actual.featureWorkerName()).toMatch(/^features:([a-z_]+,)*software_list_answers(,[a-z_]+)*$/);
  });

  it('a feature of this version is asked on its own queues', async () => {
    state.features.push('policy_window');
    state.instances.mockResolvedValue([instance('policy_window')]);
    state.getWorkers.mockResolvedValue([worker('features:policy_window')]);
    expect(await readFeatureSupport('policy_window')).toEqual({ ok: true });
    expect(await serverFeatureReady('policy_window')).toEqual({ ok: true });
    const queues = new Set(['stale-command-reaper', 'software-deployment-scheduler']);
    expect(new Set(state.getWorkers.mock.calls.flat())).toEqual(queues);
    expect(state.redis.eval.mock.calls.map((call) => call[2])).toEqual(['server-feature:policy_window']);

    // The tick's function asks the processes itself and writes the note.
    state.getWorkers.mockClear();
    state.redis.eval.mockClear();
    await noteFeatureSupport();
    expect(new Set(state.getWorkers.mock.calls.flat())).toEqual(queues);
    expect(state.redis.eval).toHaveBeenCalledTimes(1);
    expect(state.redis.eval.mock.calls[0]).toEqual([expect.stringContaining("'HSET'"), 1, 'server-feature:policy_window', '180000', '600000', '0']);
  });
});

// What the scripts decide about the times is serverFeatures.integration.test.ts, on a real Redis.
describe('note', () => {
  const HOUR = 60 * 60 * 1000;
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });

  it('is ready with a good note and a good read, too_soon without the note', async () => {
    expect(await featureNoteReady(FEATURE, QUEUES)).toEqual({ ok: true });
    state.redis.eval.mockResolvedValue(0);
    expect(await featureNoteReady(FEATURE, QUEUES)).toEqual({ ok: false, reason: 'too_soon' });
  });

  it('is not ready when the note is good and the direct read is not', async () => {
    workers['q-one'] = [UNNAMED];
    expect(await featureNoteReady(FEATURE, QUEUES)).toEqual({ ok: false, reason: 'old_process' });
  });

  it('a note that cannot be read is unreadable, also after 3 seconds without an answer', async () => {
    state.redis.eval.mockRejectedValueOnce(new Error('down'));
    expect(await featureNoteReady(FEATURE, QUEUES)).toEqual({ ok: false, reason: 'unreadable' });
    state.getRedis.mockReturnValueOnce(null);
    expect(await featureNoteReady(FEATURE, QUEUES)).toEqual({ ok: false, reason: 'unreadable' });
    vi.useFakeTimers();
    state.redis.eval.mockImplementation(never);
    const pending = featureNoteReady(FEATURE, QUEUES);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await pending).toEqual({ ok: false, reason: 'unreadable' });
  });

  it('a failed check deletes the note', async () => {
    workers['q-one'] = [];
    await noteFeature(FEATURE, QUEUES);
    expect(state.redis.del).toHaveBeenCalledWith(`server-feature:${FEATURE}`);
    expect(state.redis.eval).not.toHaveBeenCalled();
  });

  it('a note that could not be deleted starts again at the next good check, once', async () => {
    const restartArg = () => state.redis.eval.mock.calls.at(-1)![5];
    workers['q-one'] = [];
    state.redis.del.mockRejectedValueOnce(new Error('down'));
    await noteFeature(FEATURE, QUEUES);
    workers['q-one'] = [NAMED];
    // The write fails too: the restart is still owed.
    state.redis.eval.mockRejectedValueOnce(new Error('down'));
    await noteFeature(FEATURE, QUEUES);
    await noteFeature(FEATURE, QUEUES);
    expect(restartArg()).toBe('1');
    await noteFeature(FEATURE, QUEUES);
    expect(restartArg()).toBe('0');
  });

  it('never throws and ends when Redis does not answer', async () => {
    vi.useFakeTimers();
    state.redis.eval.mockImplementation(never);
    const pending = noteFeature('hanging_feature', QUEUES);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(pending).resolves.toBeUndefined();
    state.getRedis.mockImplementation(() => { throw new Error('broken'); });
    await expect(noteFeature('hanging_feature', QUEUES)).resolves.toBeUndefined();
  });

  it('logs a refused feature at most once an hour, without names of machines', async () => {
    vi.useFakeTimers();
    const refused = () => noteFeature('logged_feature', QUEUES);
    state.instances.mockRejectedValue(Object.assign(new Error('connect ECONNREFUSED secret-host:6379'), { code: 'ECONNREFUSED' }));
    await refused();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]!.join(' ')).toContain('logged_feature');
    expect(warn.mock.calls[0]!.join(' ')).toContain('unreadable (ECONNREFUSED)');
    expect(warn.mock.calls[0]!.join(' ')).not.toContain('secret-host');
    // Another reason, and a good check in between, do not log earlier.
    state.instances.mockResolvedValue([]);
    await vi.advanceTimersByTimeAsync(HOUR - 1_000);
    await refused();
    expect(warn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await refused();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1]!.join(' ')).toContain('no_process');
  });
});

/** Every `new Worker(...)` outside tests: its file, its queue name and whether its options pass `name: featureWorkerName()`. */
function workersInSource(): Array<{ file: string; queue: string | null; named: boolean }> {
  const parse = (file: string) => ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);

  /** The string that `identifier` stands for in `file`, through relative imports. */
  function textOf(file: string, identifier: string): string | null {
    const source = parse(file);
    for (const statement of source.statements) {
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (declaration.name.getText(source) !== identifier || !declaration.initializer) continue;
          const value = ts.isAsExpression(declaration.initializer) ? declaration.initializer.expression : declaration.initializer;
          return ts.isStringLiteral(value) ? value.text : null;
        }
      }
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const bindings = statement.importClause?.namedBindings;
        if (!bindings || !ts.isNamedImports(bindings)) continue;
        const found = bindings.elements.find((element) => element.name.text === identifier);
        const target = found && resolveRelativeSpec(file, statement.moduleSpecifier.text);
        if (target) return textOf(target, (found.propertyName ?? found.name).text);
      }
    }
    return null;
  }

  const found: Array<{ file: string; queue: string | null; named: boolean }> = [];
  for (const entry of readdirSync(SRC_ROOT, { recursive: true, encoding: 'utf8' })) {
    if (!entry.endsWith('.ts') || entry.endsWith('.test.ts') || entry.includes('__tests__')) continue;
    const file = path.join(SRC_ROOT, entry);
    if (!/new Worker\b/.test(readFileSync(file, 'utf8'))) continue;
    const source = parse(file);
    const visit = (node: ts.Node): void => {
      if (ts.isNewExpression(node) && /(^|\.)Worker$/.test(node.expression.getText(source))) {
        const [queue, , options] = node.arguments ?? [];
        const text = queue && (ts.isStringLiteral(queue) ? queue.text : ts.isIdentifier(queue) ? textOf(file, queue.text) : null);
        const named = !!options && ts.isObjectLiteralExpression(options)
          && options.properties.some((property) => ts.isPropertyAssignment(property)
            && property.name.getText(source) === 'name' && property.initializer.getText(source) === 'featureWorkerName()');
        found.push({ file, queue: text ?? null, named });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

describe('source', () => {
  const queues = [...new Set(Object.values(FEATURE_QUEUES).flatMap((entry) => [...entry.atLeastOne, ...entry.ifAny]))];
  const inSource = workersInSource();
  const registry = parseRegistrySource();

  it('the queues are those of the contract', () => {
    expect(FEATURE_QUEUES).toEqual({
      policy_window: { atLeastOne: ['stale-command-reaper', 'software-deployment-scheduler'], ifAny: [] },
      software_list_answers: {
        atLeastOne: ['software-compliance', 'software-remediation', 'action-intents'],
        ifAny: ['flow-runs', 'ai-agent'],
      },
    });
  });

  it.each(queues)('every worker on %s passes featureWorkerName()', (queue) => {
    const onQueue = inSource.filter((entry) => entry.queue === queue);
    expect(onQueue.length).toBeGreaterThan(0);
    expect(onQueue.filter((entry) => !entry.named).map((entry) => relPath(entry.file))).toEqual([]);
  });

  it.each(queues)('every worker on %s is global', (queue) => {
    for (const { file } of inSource.filter((entry) => entry.queue === queue)) {
      const entries = registry.filter((entry) => resolveRelativeSpec(REGISTRY_FILE, entry.spec) === file);
      expect(entries.map((entry) => entry.placement), relPath(file)).toEqual(['global']);
    }
  });

  // Their queue name is not a plain constant, so the two tests above cannot see it: say here that it is no feature queue.
  it('every worker whose queue this test cannot read is known', () => {
    expect([...new Set(inSource.filter((entry) => entry.queue === null).map((entry) => relPath(entry.file)))].sort()).toEqual([
      'jobs/agentCommandRelayWorker.ts', // one queue per API process
      'jobs/aiTranscriptSweeper.ts',
    ]);
  });

  it('every feature name fits a Redis client name', () => {
    for (const name of Object.keys(FEATURE_QUEUES)) expect(name).toMatch(/^[a-z][a-z0-9_]{0,40}$/);
  });

  it('serverFeatures.ts does not reach the database', () => {
    const reached = [...importClosure(path.join(SRC_ROOT, 'services/serverFeatures.ts'), { followDynamic: true })].map(relPath);
    expect(reached.length).toBeGreaterThan(3);
    expect(reached.filter((file) => /(^|\/)db\//.test(file))).toEqual([]);
  });
});
