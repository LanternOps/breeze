/**
 * Contract (#14216 W01): only `services/metricsStore/` names a metric table.
 *
 * The raw and rollup tables are about to be replaced by partitioned ones under
 * new names, and readers will switch by data coverage. That works only if one
 * module decides which table a read or write goes to.
 *
 *  - What it collects, in every non-test file of apps/api/src: the Drizzle
 *    models (`deviceMetrics`, `schema.metricRollups`, `schema['metricRollups']`)
 *    and the physical names inside string and template literals (raw SQL,
 *    `sql.identifier('device_metrics')`) or as object keys. The names of the
 *    planned tables count too. Comments and the `ml.metric_rollups.enabled`
 *    flag do not.
 *  - When it fails: a file outside the module names a metric table. Call the
 *    module instead. Do NOT add the file to FROZEN_ALLOWLIST: those are the
 *    files that did so on 2026-12-15, and the list only shrinks. A file that
 *    uses the words without touching a table (a `source_table` value, prose)
 *    belongs in LOGICAL_NAME_ALLOWLIST.
 *  - It also fails when an allowlisted file no longer names one (delete its
 *    entry and lower its wave's count in FROZEN_COUNTS).
 *
 * Known residual: a table name assembled at run time, and new queries added to
 * a file that is still allowlisted, are not seen.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { CURRENT_METRIC_TABLES, PLANNED_METRIC_STATE_TABLES, PLANNED_METRIC_TABLES } from './tables';

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const MODULE_DIR = 'services/metricsStore/';

/** Test support that is not named `*.test.ts`: it mocks the schema, it queries nothing. */
const TEST_SUPPORT = new Set(['routes/agents/heartbeatTestHarness.ts']);

/** The one file outside the module that may import the name list itself (the boot sweep). */
const TABLE_LIST_IMPORTER = 'extensions/tenancyTripwire.ts';

type Wave = 'W2a-2' | 'W2a-3' | 'W2a-4' | 'W2b-2' | 'W2b-3' | 'W3b' | 'W4a';

const READS = 'reads a metric table directly';
const REGISTRATION =
  'tenancy registration of the current tables (rows for the new tables then need their own permanent entry)';
const MODEL = 'Drizzle model of the current tables';

/** Files that named a metric table on 2026-12-15, and the wave (plan key) that removes each. */
const FROZEN_ALLOWLIST: Record<string, { reason: string; removedBy: Wave }> = {
  'routes/analytics.ts': { reason: READS, removedBy: 'W2a-2' },
  'routes/devices/metrics.ts': { reason: READS, removedBy: 'W2a-2' },
  'routes/metrics.ts': { reason: READS, removedBy: 'W2a-2' },
  'services/aiToolsAnalytics.ts': { reason: READS, removedBy: 'W2a-2' },
  'services/aiToolsPerformance.ts': { reason: READS, removedBy: 'W2a-2' },
  'services/alertCorrelationRca.ts': { reason: READS, removedBy: 'W2a-2' },
  'services/portal/performanceReadModel.ts': { reason: READS, removedBy: 'W2a-2' },
  'services/volumeForecastInputs.ts': { reason: READS, removedBy: 'W2a-2' },

  'routes/devices/diagnose.ts': { reason: READS, removedBy: 'W2a-3' },
  'routes/devices/processSamples.ts': { reason: READS, removedBy: 'W2a-3' },
  'routes/reports/data.ts': { reason: READS, removedBy: 'W2a-3' },
  'services/aiToolsDevice.ts': { reason: READS, removedBy: 'W2a-3' },
  'services/aiToolsDeviceInventory.ts': { reason: READS, removedBy: 'W2a-3' },
  'services/alertConditions/utils.ts': { reason: READS, removedBy: 'W2a-3' },
  'services/deviceListQuery/rows.ts': { reason: READS, removedBy: 'W2a-3' },
  'services/deviceListQuery/sort.ts': { reason: READS, removedBy: 'W2a-3' },
  'services/filterEngine.ts': { reason: READS, removedBy: 'W2a-3' },
  'services/reportGenerationService.ts': { reason: READS, removedBy: 'W2a-3' },

  'jobs/alertWorker.ts': { reason: 'unused import of the model', removedBy: 'W2a-4' },
  'routes/agents/heartbeat.ts': { reason: 'writes the raw device sample', removedBy: 'W2a-4' },
  'routes/agents/processSample.ts': { reason: 'writes the raw process sample', removedBy: 'W2a-4' },
  'services/aiToolsExportDatasets/metrics.ts': { reason: READS, removedBy: 'W2a-4' },
  'services/outcomeProbes.ts': { reason: 'probes a table chosen at run time', removedBy: 'W2a-4' },

  'services/metricRollups.ts': { reason: 'rollup SQL', removedBy: 'W2b-2' },

  'services/metricAnomalies.ts': { reason: 'detector SQL', removedBy: 'W2b-3' },
  'services/metricAnomalyEpisodes.ts': { reason: 'detector SQL (clean-bucket count)', removedBy: 'W2b-3' },

  'jobs/deviceMetricsRetention.ts': { reason: 'old-table prune', removedBy: 'W3b' },
  'jobs/processSampleRetention.ts': { reason: 'old-table prune', removedBy: 'W3b' },

  'db/schema/analytics.ts': { reason: MODEL, removedBy: 'W4a' },
  'db/schema/devices.ts': { reason: MODEL, removedBy: 'W4a' },
  'routes/devices/core.ts': { reason: `${REGISTRATION}; its reads move in W2a-3`, removedBy: 'W4a' },
  'services/deviceCascadeTables.ts': { reason: REGISTRATION, removedBy: 'W4a' },
  'services/deviceInstallBoundary/classification.ts': { reason: REGISTRATION, removedBy: 'W4a' },
  'services/metricRollupMaintenance.ts': { reason: 'partition maintenance of the old rollups', removedBy: 'W4a' },
  'services/orgMergeRegistry.ts': { reason: REGISTRATION, removedBy: 'W4a' },
  'services/tenantCascade.ts': { reason: REGISTRATION, removedBy: 'W4a' },
  'services/tenantExportPolicyRegistry.ts': { reason: REGISTRATION, removedBy: 'W4a' },
};

/** Entries per wave. A number here may only go down; a wave that empties its row deletes it. */
const FROZEN_COUNTS: Partial<Record<Wave, number>> = {
  'W2a-2': 8,
  'W2a-3': 10,
  'W2a-4': 5,
  'W2b-2': 1,
  'W2b-3': 2,
  'W3b': 2,
  'W4a': 9,
};

/**
 * Files that use the words without touching a table. Permanent, and held to it:
 * a Drizzle model or a SQL clause in one of them fails.
 */
const LOGICAL_NAME_ALLOWLIST: Record<string, string> = {
  'services/metricAnomalyEpisodeKeys.ts': 'logical source name: keys by the CHECK-backed `source_table` value',
  'services/retentionMetrics.ts': 'prose: the help text of a maintenance metric',
};

const TABLE_NAMES: readonly string[] = [
  ...CURRENT_METRIC_TABLES,
  ...PLANNED_METRIC_TABLES,
  ...PLANNED_METRIC_STATE_TABLES,
];
const MODEL_NAMES = new Set(
  TABLE_NAMES.map((name) => name.replace(/_([a-z0-9])/g, (_match, char: string) => char.toUpperCase())),
);
// `metric_rollups` with any suffix: its partitions, default table and staging schema.
const TABLE_NAME = new RegExp(
  `(?<!ml\\.)(?<![A-Za-z0-9_])(?:metric_rollups\\w*|${TABLE_NAMES.join('|')})(?![A-Za-z0-9_])`,
);
const SQL_CLAUSE = new RegExp(
  `\\b(?:from|join|into|update|table|truncate|only)\\s+(?:public\\.)?(?:${TABLE_NAMES.join('|')})\\b`,
  'i',
);
const MAYBE = new RegExp([...TABLE_NAMES, ...MODEL_NAMES].join('|'));

type Mention = { kind: 'model' | 'name' | 'sql'; text: string };

function mentions(source: string): Mention[] {
  if (!MAYBE.test(source)) return [];
  const out: Mention[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      if (MODEL_NAMES.has(node.text)) out.push({ kind: 'model', text: node.text });
      else if (TABLE_NAME.test(node.text)) out.push({ kind: 'name', text: node.text });
    } else if (
      ts.isStringLiteralLike(node) ||
      node.kind === ts.SyntaxKind.TemplateHead ||
      node.kind === ts.SyntaxKind.TemplateMiddle ||
      node.kind === ts.SyntaxKind.TemplateTail
    ) {
      const { text } = node as ts.LiteralLikeNode;
      if (MODEL_NAMES.has(text) && ts.isElementAccessExpression(node.parent)) out.push({ kind: 'model', text });
      const match = TABLE_NAME.exec(text);
      if (match) out.push({ kind: SQL_CLAUSE.test(text) ? 'sql' : 'name', text: match[0] });
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('scan.ts', source, ts.ScriptTarget.Latest, true));
  return out;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.(test|spec|d)\.tsx?$/.test(name) ? [path] : [];
  });
}

const FILES = sourceFiles(SRC_ROOT)
  .map((path) => ({ rel: relative(SRC_ROOT, path).split(sep).join('/'), source: readFileSync(path, 'utf8') }))
  .filter(({ rel }) => !rel.startsWith(MODULE_DIR) && !TEST_SUPPORT.has(rel));
const FOUND = new Map(
  FILES.map(({ rel, source }) => [rel, mentions(source)] as const).filter(([, found]) => found.length > 0),
);

describe('only metricsStore names a metric table (#14216 W01)', () => {
  it('the scan read the source tree', () => {
    expect(FILES.length).toBeGreaterThan(500);
  });

  it('no file outside the module and the allowlists names one', () => {
    const offenders = [...FOUND]
      .filter(([rel]) => !(rel in FROZEN_ALLOWLIST) && !(rel in LOGICAL_NAME_ALLOWLIST))
      .map(([rel, found]) => `${rel}: ${[...new Set(found.map((mention) => mention.text))].join(', ')}`);
    expect(
      offenders,
      'call services/metricsStore instead; do not extend FROZEN_ALLOWLIST. ' +
        'Only a `source_table` value or prose? Add the file to LOGICAL_NAME_ALLOWLIST with the reason.',
    ).toEqual([]);
  });

  it('the frozen list has not grown', () => {
    const counts: Partial<Record<Wave, number>> = {};
    for (const { removedBy } of Object.values(FROZEN_ALLOWLIST)) counts[removedBy] = (counts[removedBy] ?? 0) + 1;
    expect(counts).toEqual(FROZEN_COUNTS);
  });

  it('every allowlisted file still names one (else delete its entry)', () => {
    const stale = [...Object.keys(FROZEN_ALLOWLIST), ...Object.keys(LOGICAL_NAME_ALLOWLIST)].filter(
      (rel) => !FOUND.has(rel),
    );
    expect(stale).toEqual([]);
  });

  it('the permanent entries use the words only, never a model or a SQL clause', () => {
    const access = Object.keys(LOGICAL_NAME_ALLOWLIST).filter((rel) =>
      (FOUND.get(rel) ?? []).some((mention) => mention.kind !== 'name'),
    );
    expect(access).toEqual([]);
  });

  it('only the boot sweep imports the table list, so no one borrows a name from it', () => {
    const importers = FILES.filter(({ source }) => /['"][^'"]*metricsStore\/tables(?:\.js)?['"]/.test(source)).map(
      ({ rel }) => rel,
    );
    expect(importers).toEqual([TABLE_LIST_IMPORTER]);
  });
});

describe('what the scan counts as naming a table', () => {
  it.each([
    ["import { deviceMetrics } from '../db/schema';", 'model'],
    ['db.select().from(schema.metricRollups);', 'model'],
    ["db.select().from(schema['metricRollups']);", 'model'],
    ['const q = sql`SELECT 1 FROM device_process_samples dps`;', 'sql'],
    ['const q = sql`SELECT ${x} FROM public.metric_rollups WHERE ${y}`;', 'sql'],
    ["sql.identifier('device_metrics');", 'name'],
    ["const leaf = 'metric_rollups_default';", 'name'],
    ['const registry = { device_metrics: 1 };', 'name'],
    ['const q = sql`INSERT INTO device_rollups_5m VALUES (1)`;', 'sql'],
    ['db.insert(deviceMetricsV2);', 'model'],
  ])('%s', (source, kind) => {
    expect(mentions(source).map((mention) => mention.kind)).toEqual([kind]);
  });

  it.each([
    '// reads device_metrics\nconst a = 1;',
    "const flag = 'ml.metric_rollups.enabled';",
    "import { rollup } from './metricRollups';",
    "recordRetentionRun('device_metrics_retention');",
    'const deviceMetricsRetention = 1;',
  ])('not %j', (source) => {
    expect(mentions(source)).toEqual([]);
  });
});
