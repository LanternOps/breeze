import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Every job that deletes rows by age takes its window and batch bounds from
 * the server. A queued job may lengthen the window (jobRetentionDays) and
 * lower a batch bound (jobBatchBound), never the reverse.
 *
 * The scan works on the whole file text (reads that span lines count), follows
 * the payload through renamed variables, destructuring and optional chaining,
 * and walks every directory under jobs/. A file that deletes by age must be
 * on the sweeper list (the naming rule or AGE_DELETERS) or in NOT_AGE_DELETION
 * with its reason, so a new sweeper cannot be missed by name.
 */
const JOBS = __dirname;

/** Payload fields that set a window, a cutoff or a batch bound. */
const GOVERNED_NAME = /^(?:\w*Days|batchSize|\w*BatchSize|maxBatches|\w*MaxBatches|cutoff\w*|\w*Cutoff)$/;
/** The only calls a governed field may be read straight into. */
const WRAPPERS = new Set(['jobRetentionDays', 'jobBatchBound']);

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (m, lead: string) => lead + ' '.repeat(m.length - lead.length));
}

type Root = 'job' | 'payload';

/**
 * The rule, on the syntax tree: in a sweeper the job payload may appear only
 * as the object of a member access to a named field (`p.field`, `p?.field`,
 * `p['field']`, or a destructured key), and a governed field read that way
 * must be the direct first argument of jobRetentionDays / jobBatchBound.
 * Handing the payload (or the job) to a function declared in the same file is
 * followed: that function's parameter is then the payload. Any other use of
 * the payload as a whole value (spread, an argument to anything else,
 * assignment, Object.assign, a default value, a return) is reported.
 *
 * The payload is found from: a parameter typed `Job` / `Job<…>` (the job) or
 * naming a `*JobData*` type (the payload); the first parameter of the
 * processor given to `new Worker(name, processor)`; `job.data`; and whatever
 * it is bound to after that (aliases, default values, a declared object it is
 * spread into, a local callee's parameter), to a fixpoint. Returns
 * `line: what` strings: `payload read <field>` or `payload used whole (<how>)`
 * / `job used whole (<how>)`.
 */
export function findPayloadReads(source: string): string[] {
  const fileName = 'sweeper.ts';
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const base = ts.createCompilerHost({});
  const program = ts.createProgram({
    rootNames: [fileName],
    options: { noLib: true, noResolve: true, types: [] },
    host: {
      ...base,
      getSourceFile: (name) => (name === fileName ? sf : undefined),
      fileExists: (name) => name === fileName,
      readFile: () => source,
    },
  });
  const checker = program.getTypeChecker();
  const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const eachNode = (fn: (n: ts.Node) => void) => {
    const walk = (n: ts.Node) => { fn(n); ts.forEachChild(n, walk); };
    walk(sf);
  };

  const roots = new Map<ts.Symbol, Root>();
  const mark = (name: ts.Node, root: Root): boolean => {
    const symbol = checker.getSymbolAtLocation(name);
    if (!symbol || roots.get(symbol) === root || roots.get(symbol) === 'payload') return false;
    roots.set(symbol, root);
    return true;
  };

  /** `Job` / `Job<…>` → job; a type naming `*JobData*` anywhere in it → payload. */
  const rootOfType = (type: ts.TypeNode | undefined): Root | null => {
    if (!type) return null;
    if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && type.typeName.text === 'Job') return 'job';
    let payload = false;
    const walk = (n: ts.Node) => {
      if (ts.isTypeReferenceNode(n) && /JobData/.test(n.typeName.getText(sf))) payload = true;
      ts.forEachChild(n, walk);
    };
    walk(type);
    return payload ? 'payload' : null;
  };

  /** Climb parens, `as`, `!`, `satisfies` and an `x ?? {}` / `x || {}` default. */
  const outer = (node: ts.Node): ts.Node => {
    let cur = node;
    for (let p = cur.parent; p; p = cur.parent) {
      const wrapper = ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p)
        || ts.isSatisfiesExpression(p) || ts.isTypeAssertionExpression(p)
        || (ts.isBinaryExpression(p) && p.left === cur
          && (p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || p.operatorToken.kind === ts.SyntaxKind.BarBarToken)
          && ts.isObjectLiteralExpression(p.right) && p.right.properties.length === 0);
      if (!wrapper) break;
      cur = p;
    }
    return cur;
  };

  const rootOf = (expr: ts.Node): Root | null => {
    if (ts.isIdentifier(expr)) {
      const symbol = ts.isShorthandPropertyAssignment(expr.parent) && expr.parent.name === expr
        ? checker.getShorthandAssignmentValueSymbol(expr.parent)
        : checker.getSymbolAtLocation(expr);
      return symbol ? roots.get(symbol) ?? null : null;
    }
    if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'data' && rootOf(expr.expression) === 'job') return 'payload';
    return null;
  };

  /** A function declared in this file that `callee` names, if any. */
  const localFunction = (callee: ts.Expression): ts.SignatureDeclaration | null => {
    const symbol = ts.isIdentifier(callee) ? checker.getSymbolAtLocation(callee) : undefined;
    const decl = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
    if (!decl) return null;
    if (ts.isFunctionDeclaration(decl)) return decl;
    if (ts.isVariableDeclaration(decl) && decl.initializer
      && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) return decl.initializer;
    return null;
  };

  /** A declaring occurrence of a name, not a use of it. */
  const isDeclarationName = (n: ts.Node) => ts.isIdentifier(n)
    && (ts.isParameter(n.parent) || ts.isVariableDeclaration(n.parent) || ts.isBindingElement(n.parent))
    && (n.parent as ts.NamedDeclaration).name === n;

  /** Every use of a root: the node, its outermost wrapper and that wrapper's parent. */
  const eachUse = (fn: (n: ts.Node, root: Root, o: ts.Node, p: ts.Node) => void) => eachNode((n) => {
    if (!(ts.isIdentifier(n) || ts.isPropertyAccessExpression(n)) || isDeclarationName(n)) return;
    const root = rootOf(n);
    if (!root) return;
    const o = outer(n);
    if (o.parent) fn(n, root, o, o.parent);
  });

  const handedToLocal = (o: ts.Node, p: ts.Node): ts.ParameterDeclaration | null => {
    if (!ts.isCallExpression(p) || !p.arguments.includes(o as ts.Expression)) return null;
    return localFunction(p.expression)?.parameters[p.arguments.indexOf(o as ts.Expression)] ?? null;
  };

  /** `{ data }` / `{ data: d }` taken from the job: the bound name is the payload. */
  const dataOfJob = (pattern: ts.ObjectBindingPattern): boolean => {
    let changed = false;
    for (const el of pattern.elements) {
      const key = el.propertyName ?? el.name;
      if (ts.isIdentifier(key) && key.text === 'data' && ts.isIdentifier(el.name)) changed = mark(el.name, 'payload') || changed;
    }
    return changed;
  };

  for (let changed = true; changed;) {
    changed = false;
    eachNode((n) => {
      if (ts.isParameter(n)) {
        const root = rootOfType(n.type);
        if (root && ts.isIdentifier(n.name)) changed = mark(n.name, root) || changed;
        if (root === 'job' && ts.isObjectBindingPattern(n.name)) changed = dataOfJob(n.name) || changed;
      }
      if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'Worker' && n.arguments?.[1]) {
        const processor = n.arguments[1];
        const fn = ts.isArrowFunction(processor) || ts.isFunctionExpression(processor) ? processor : localFunction(processor);
        const first = fn?.parameters[0];
        if (first && ts.isIdentifier(first.name)) changed = mark(first.name, 'job') || changed;
        if (first && ts.isObjectBindingPattern(first.name)) changed = dataOfJob(first.name) || changed;
      }
    });
    eachUse((_n, root, o, p) => {
      if (root === 'job' && ts.isVariableDeclaration(p) && p.initializer === o && ts.isObjectBindingPattern(p.name)) {
        changed = dataOfJob(p.name) || changed;
      }
      const param = handedToLocal(o, p);
      if (param && ts.isIdentifier(param.name)) changed = mark(param.name, root) || changed;
      if ((ts.isVariableDeclaration(p) || ts.isParameter(p)) && p.initializer === o && ts.isIdentifier(p.name)) {
        changed = mark(p.name, root) || changed;
      }
      if (root === 'payload' && ts.isSpreadAssignment(p)) {
        const holder = outer(p.parent).parent;
        if (holder && ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)) changed = mark(holder.name, 'payload') || changed;
      }
    });
  }

  const hits: string[] = [];
  const fieldRead = (field: string, at: ts.Node) => {
    if (!GOVERNED_NAME.test(field)) return;
    const o = outer(at);
    const p = o.parent;
    if (p && ts.isCallExpression(p) && p.arguments[0] === o && ts.isIdentifier(p.expression) && WRAPPERS.has(p.expression.text)) return;
    hits.push(`${lineOf(at)}: payload read ${field}`);
  };
  const destructured = (pattern: ts.ObjectBindingPattern) => {
    for (const el of pattern.elements) {
      if (el.dotDotDotToken) { hits.push(`${lineOf(el)}: payload used whole (rest)`); continue; }
      const key = el.propertyName ?? el.name;
      if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) fieldRead(key.text, el);
    }
  };
  const how = (o: ts.Node, p: ts.Node): string => {
    if (ts.isSpreadAssignment(p) || ts.isSpreadElement(p)) return 'spread';
    if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.arguments?.includes(o as ts.Expression)) {
      return `argument to ${ts.isNewExpression(p) ? 'new ' : ''}${p.expression.getText(sf)}`;
    }
    if (ts.isParameter(p)) return 'default value';
    if (ts.isVariableDeclaration(p) || (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken)) return 'assigned';
    if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) return 'object property';
    if (ts.isReturnStatement(p) || ts.isArrowFunction(p)) return 'returned';
    return ts.SyntaxKind[p.kind];
  };

  eachNode((n) => {
    if (ts.isParameter(n) && ts.isObjectBindingPattern(n.name) && rootOfType(n.type) === 'payload') destructured(n.name);
  });
  eachUse((n, root, o, p) => {
    if (handedToLocal(o, p)) return; // followed into the callee
    if (root === 'job') {
      if (ts.isPropertyAccessExpression(p) && p.expression === o) return; // job.data, job.id, job.name
      if (ts.isVariableDeclaration(p) && p.initializer === o && ts.isObjectBindingPattern(p.name)) return; // { data } = job
      hits.push(`${lineOf(n)}: job used whole (${how(o, p)})`);
      return;
    }
    if (ts.isPropertyAccessExpression(p) && p.expression === o) { fieldRead(p.name.text, p); return; }
    if (ts.isElementAccessExpression(p) && p.expression === o && ts.isStringLiteralLike(p.argumentExpression)) {
      fieldRead(p.argumentExpression.text, p);
      return;
    }
    if (ts.isVariableDeclaration(p) && p.initializer === o && ts.isObjectBindingPattern(p.name)) { destructured(p.name); return; }
    hits.push(`${lineOf(n)}: payload used whole (${how(o, p)})`);
  });
  return hits;
}

/**
 * Compares each file's hits with the allow list, keyed `<file> <hit without
 * its line>` and counted, so a second raw read of an allowed field fails and
 * an entry no longer used fails too.
 */
export function checkAllowList(
  hitsByFile: Record<string, string[]>,
  allowed: Record<string, number>,
): { offenders: string[]; stale: string[] } {
  const found = new Map<string, number[]>();
  for (const [file, hits] of Object.entries(hitsByFile)) {
    for (const hit of hits) {
      const [, line, what] = hit.match(/^(\d+): (.*)$/)!;
      const key = `${file} ${what}`;
      found.set(key, [...(found.get(key) ?? []), Number(line)]);
    }
  }
  const offenders = [...found].filter(([key, lines]) => lines.length !== (allowed[key] ?? 0))
    .map(([key, lines]) => `${key}: ${lines.length} found, ${allowed[key] ?? 0} allowed (lines ${lines.join(', ')})`);
  const stale = Object.keys(allowed).filter((key) => !found.has(key));
  return { offenders, stale };
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' || name === '__fixtures__' ? [] : walk(path);
    return /\.ts$/.test(name) && !/\.(test|spec|d)\.ts$/.test(name) && name !== 'testHelpers.ts' ? [path] : [];
  });
}

const rel = (path: string) => relative(JOBS, path).split('\\').join('/');

/** The naming rule: `*Retention.ts`, `*RetentionWorker.ts`, anything under historyRetention/. */
const byName = (file: string) => /Retention(Worker)?\.ts$/.test(file) || file.startsWith('historyRetention/');

/** Jobs that delete by age under another name. Scanned like the named sweepers. */
const AGE_DELETERS: Record<string, string> = {
  'aiAgentGraduationWorker.ts': 'op evidence older than a constant window',
  'enrollmentKeyCleanup.ts': 'expired keys past an env purge window; idempotency claims past a constant',
  'eventDispatchWorker.ts': 'delivery receipts past constant intervals, constant batch',
  'offlineDetector.ts': 'offline effects pruned by age',
  'softwareRemediationRequestCleanup.ts': 'expired remediation requests',
  'softwareUploadSessionCleanup.ts': 'expired upload sessions',
  'ticketAttachmentReaper.ts': 'unattached uploads past a constant age',
  'topologyOutboxWorker.ts': 'delivered topology outbox rows',
  'topologyPresenceWorker.ts': 'presence days past a constant window',
  'trustPageSnapshotWorker.ts': 'old non-current snapshots and access data',
  'removedDevicePurge.ts': 'removed devices past their purge window',
  'workspaceReaper.ts': 'sandboxes past their deadline',
};

/** Files the age-deletion heuristic matches that do not delete by age, each with its reason. */
const NOT_AGE_DELETION: Record<string, string> = {
  'agentCommandRelayWorker.ts': 'Set.delete on the in-memory set of sends waiting for a follow-up, and a Date.now() queue-age metric; deletes no rows',
  'retentionBatch.ts': 'the shared batch helpers; no window of its own',
  'retentionTarget.ts': 'the shared target runner; windows come from each target',
  'discoveryWorker.ts': 'replaces topology rows for one scan, not by age',
  'reconcileTopology.ts': 'removes links no longer observed, not by age',
  'monitorScriptWorker.ts': 'Map.delete on an in-memory log throttle',
  's1Sync.ts': 'removes mappings for unmapped sites, not by age',
  'softwareComplianceWorker.ts': 'clears results for a deleted or changed policy, not by age',
  'topologyBootstrapPass.ts': 'Map.delete on an in-memory deferral map',
  'patchJobExecutor.ts': 'Set.delete on the in-memory set of reported jobs, and age limits for starting and sending; deletes no rows',
  'patchSchedulerWorker.ts': 'Map.delete on in-memory stall trackers',
  'unifiTelemetryWorker.ts': 'Map.delete on an in-memory log throttle',
  'wingetIndexSyncWorker.ts': 'prunes index rows of an older sync generation after a complete walk, not by age; the time check spaces queued runs',
  'backupRetiredDrain.ts': 'removes the stored files of restore points that retention has already retired; what may go is decided by record, and it takes no window or batch size from a job',
};

const DELETES = /DELETE\s+FROM|\.delete\(\s*\w|pruneInCtidBatches|runRetentionTargets|\bprune\w*\(/;
const BY_AGE = /Date\.now\(\)\s*-|\bINTERVAL\b|interval\s*'|\bcutoff\w*\b|[rR]etentionDays|olderThan|now\(\)\s*-/i;

function ageDeleters(): string[] {
  return walk(JOBS)
    .map(rel)
    .filter((file) => {
      const text = stripComments(readFileSync(join(JOBS, file), 'utf8'));
      return DELETES.test(text) && BY_AGE.test(text);
    });
}

function sweeperFiles(): string[] {
  const all = walk(JOBS).map(rel);
  return all.filter((file) => byName(file) || file in AGE_DELETERS);
}

/**
 * Deliberate exceptions, each with its reason, matched by file, use and count.
 *
 * Raw reads of a governed field:
 * - auditRetention lets an operator raise its batch ceiling for one
 *   hand-queued run to drain a backlog (the processor passes the two fields
 *   on, pruneExpiredAuditLogs reads them through resolveLimit); its window is
 *   per-org policy, never read from the payload.
 * - playbookRetention checks its payload inline: a value above the server
 *   window lengthens it, anything else keeps the server window (the
 *   jobRetentionDays rule, with no cap).
 * - offlineDetector's cutoffAt is the offline-marking cutoff its own sweep
 *   carries from page to page (tested, then read, in one expression); it
 *   marks devices offline and deletes nothing, and the age deletion it
 *   triggers uses a constant window.
 *
 * The payload used whole:
 * - aiAgentGraduationWorker assigns its payload to a `never` binding, the
 *   compile-time check that every task kind is handled.
 * - eventDispatchWorker parses each payload with its schema (route-event,
 *   deliver-event; neither carries a window or batch field) and reads the
 *   identifiers of a payload that failed to parse.
 */
const ALLOWED: Readonly<Record<string, number>> = {
  'auditRetention.ts payload read batchSize': 2,
  'auditRetention.ts payload read maxBatches': 2,
  'playbookRetention.ts payload read retentionDays': 1,
  'offlineDetector.ts payload read cutoffAt': 2,
  'aiAgentGraduationWorker.ts payload used whole (assigned)': 1,
  'eventDispatchWorker.ts payload used whole (argument to routeEventJobDataSchema.parse)': 1,
  'eventDispatchWorker.ts payload used whole (argument to deliverEventJobDataSchema.parse)': 1,
  'eventDispatchWorker.ts payload used whole (assigned)': 1,
};

describe('retention sweepers take window and batch bounds from the server', () => {
  it('finds the sweepers, subdirectories included', () => {
    const files = sweeperFiles();
    expect(files.length).toBeGreaterThan(40);
    expect(files).toContain('historyRetention/index.ts');
    expect(files).toContain('historyRetention/shared.ts');
    for (const file of Object.keys(AGE_DELETERS)) expect(files).toContain(file);
  });

  it('every job file that deletes by age is on the sweeper list or named as not age-based', () => {
    const missing = ageDeleters().filter((file) => !byName(file) && !(file in AGE_DELETERS) && !(file in NOT_AGE_DELETION));
    expect(missing).toEqual([]);
  });

  it('the exception lists name files that exist', () => {
    const all = new Set(walk(JOBS).map(rel));
    for (const file of [...Object.keys(AGE_DELETERS), ...Object.keys(NOT_AGE_DELETION)]) expect(all.has(file), file).toBe(true);
  });

  it('no sweeper reads its window or a batch bound straight from the job payload, or uses the payload whole', () => {
    const hitsByFile: Record<string, string[]> = {};
    for (const file of sweeperFiles()) hitsByFile[file] = findPayloadReads(readFileSync(join(JOBS, file), 'utf8'));
    const { offenders, stale } = checkAllowList(hitsByFile, ALLOWED);
    expect(offenders).toEqual([]);
    expect(stale).toEqual([]);
  });
});

describe('the allow list', () => {
  it('matches by file, use and count: a second raw read of an allowed field fails, and an unused entry fails', () => {
    const allowed = { 'a.ts payload read batchSize': 1 };
    expect(checkAllowList({ 'a.ts': ['10: payload read batchSize'] }, allowed)).toEqual({ offenders: [], stale: [] });
    expect(checkAllowList({ 'a.ts': ['10: payload read batchSize', '40: payload read batchSize'] }, allowed).offenders)
      .toEqual(['a.ts payload read batchSize: 2 found, 1 allowed (lines 10, 40)']);
    expect(checkAllowList({ 'a.ts': [] }, allowed).stale).toEqual(['a.ts payload read batchSize']);
    expect(checkAllowList({ 'b.ts': ['3: payload read batchSize'] }, allowed).offenders)
      .toEqual(['b.ts payload read batchSize: 1 found, 0 allowed (lines 3)']);
  });
});

describe('the payload scan itself', () => {
  const sweeper = (body: string) => `
    import { Worker, type Job } from 'bullmq';
    interface RetentionJobData { retentionDays?: number; batchSize?: number; maxBatches?: number }
    const DEFAULT_DAYS = 30;
    ${body}
  `;

  it('accepts reads wrapped in jobRetentionDays / jobBatchBound, also across lines', () => {
    expect(findPayloadReads(sweeper(`
      export async function prune(data: RetentionJobData = {}) {
        const days = jobRetentionDays(data.retentionDays, DEFAULT_DAYS, 365);
        const size = jobBatchBound(
          data?.batchSize,
          100,
        );
        return { days, size };
      }
      new Worker<RetentionJobData>('q', async (job: Job<RetentionJobData>) => prune(job.data));
    `))).toEqual([]);
  });

  it('rejects a payload read through a renamed variable', () => {
    expect(findPayloadReads(sweeper(`
      new Worker<RetentionJobData>('q', async (job: Job<RetentionJobData>) => {
        const d = job.data;
        const days = resolveRetentionDays(d.retentionDays, DEFAULT_DAYS, 365);
        return days;
      });
    `))).toEqual([
      expect.stringMatching(/payload used whole \(assigned\)/),
      expect.stringMatching(/payload read retentionDays/),
    ]);
  });

  it('rejects a renamed processor parameter, optional chaining and a read split over lines', () => {
    const hits = findPayloadReads(sweeper(`
      new Worker('q', async (j) => {
        const size = Math.max(1, j.data?.batchSize ?? 100);
        const max = Math.max(1, j
          .data
          ?.maxBatches ?? 5);
        return size + max;
      });
    `));
    expect(hits).toEqual([
      expect.stringMatching(/payload read batchSize/),
      expect.stringMatching(/payload read maxBatches/),
    ]);
  });

  it('rejects destructuring, in a declaration or a parameter', () => {
    const hits = findPayloadReads(sweeper(`
      function a(job: Job<RetentionJobData>) {
        const { retentionDays, batchSize: size } = job.data;
        return retentionDays + size;
      }
      function b({ maxBatches }: RetentionJobData) { return maxBatches; }
    `));
    expect(hits).toEqual(expect.arrayContaining([
      expect.stringMatching(/payload read retentionDays/),
      expect.stringMatching(/payload read batchSize/),
      expect.stringMatching(/payload read maxBatches/),
    ]));
  });

  it('follows `const { data } = job` and a bracket read', () => {
    const hits = findPayloadReads(sweeper(`
      new Worker('q', async (job: Job<RetentionJobData>) => {
        const { data } = job;
        return data['retentionDays'];
      });
    `));
    expect(hits).toEqual([expect.stringMatching(/payload read retentionDays/)]);
  });

  it('rejects the payload handed whole to a helper from another file', () => {
    expect(findPayloadReads(sweeper(`
      import { windowOf } from './windowHelpers';
      new Worker<RetentionJobData>('q', async (job: Job<RetentionJobData>) => windowOf(job.data));
    `))).toEqual([expect.stringMatching(/payload used whole \(argument to windowOf\)/)]);
  });

  it('rejects the payload spread into a call', () => {
    expect(findPayloadReads(sweeper(`
      function prune(opts: { retentionDays?: number }) { return opts.retentionDays; }
      new Worker<RetentionJobData>('q', async (job: Job<RetentionJobData>) => prune({ ...job.data }));
    `))).toEqual(expect.arrayContaining([expect.stringMatching(/payload used whole \(spread\)/)]));
  });

  it('rejects the payload spread into a constant', () => {
    expect(findPayloadReads(sweeper(`
      new Worker<RetentionJobData>('q', async (job: Job<RetentionJobData>) => {
        const opts = { ...job.data };
        return opts.retentionDays;
      });
    `))).toEqual(expect.arrayContaining([expect.stringMatching(/payload used whole \(spread\)/)]));
  });

  it('rejects the payload copied with Object.assign', () => {
    expect(findPayloadReads(sweeper(`
      new Worker<RetentionJobData>('q', async (job: Job<RetentionJobData>) => {
        const opts = Object.assign({}, job.data);
        return opts.retentionDays;
      });
    `))).toEqual(expect.arrayContaining([expect.stringMatching(/payload used whole \(argument to Object\.assign\)/)]));
  });

  it('rejects the payload as a default parameter value', () => {
    expect(findPayloadReads(sweeper(`
      export function prune(data: RetentionJobData, opts = data) { return opts.retentionDays; }
    `))).toEqual(expect.arrayContaining([expect.stringMatching(/payload used whole \(default value\)/)]));
  });

  it('follows a payload defaulted with `?? {}` into an alias, and a destructured processor parameter', () => {
    expect(findPayloadReads(sweeper(`
      new Worker('q', async (job: Job<RetentionJobData>) => {
        const d = (job.data ?? {}) as RetentionJobData;
        return d.batchSize;
      });
      new Worker('r', async ({ data }) => data.maxBatches);
    `))).toEqual([
      expect.stringMatching(/payload used whole \(assigned\)/),
      expect.stringMatching(/payload read batchSize/),
      expect.stringMatching(/payload read maxBatches/),
    ]);
  });

  it('ignores the same names on values that are not the payload', () => {
    expect(findPayloadReads(sweeper(`
      const knobs = { batchSize: 10 };
      function run(opts: { batchSize: number }) { return opts.batchSize + knobs.batchSize; }
      queue.add('cleanup', { retentionDays: DEFAULT_DAYS, batchSize: 100 });
    `))).toEqual([]);
  });
});
