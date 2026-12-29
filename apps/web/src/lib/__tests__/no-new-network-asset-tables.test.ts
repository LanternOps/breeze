/**
 * Guard: no new hand-drawn list of network assets (#15691).
 * Discovery, Monitoring and Printers mount NetworkAssetListView
 * (components/networkAssets/NetworkAssetListView.tsx).
 *
 * Flags a non-test .tsx outside components/shared/list/ that BOTH draws rows
 * (<table, <tbody, or <DataCard inside a .map() ) AND reads network asset rows
 * (imports one of their types, or calls a route that lists them). Lexical, so it
 * can be fooled; it exists to make the shared list the obvious path, not to
 * prove compliance.
 *
 * Baseline: baselines/no-new-network-asset-tables.txt, one `path | <reason>` per
 * line, sorted by path: files that draw something else with those types.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { drawsRows, importedNames, listSourceFiles, readBaseline, stripComments, WEB_SRC } from './uiCoherenceGuard';

const NAME = 'no-new-network-asset-tables';

const ASSET_TYPE_NAMES = new Set([
  'ApiDiscoveryAsset', 'DiscoveredAsset', 'DiscoveredAssetApprovalStatus', 'DiscoveredAssetType',
  'NetworkAssetListRow', 'PrinterFleetResponse', 'PrinterFleetRow',
]);

/** The routes that answer with a list. `/discovery/assets/<id>` is one asset, and `'/monitoring/printers'` is a page unless it is fetched. */
const ASSET_LIST_ROUTE = /\/(?:network|discovery|monitoring)\/assets(?:['"`?]|\$\{)|\/monitoring\/printers(?:\?|\$\{)|fetchWithAuth\(\s*['"`]\/monitoring\/printers['"`]/;

/** True when the comment-stripped source draws network asset rows by hand. */
const drawsAssetTable = (src: string): boolean =>
  drawsRows(src) && (importedNames(src).some((name) => ASSET_TYPE_NAMES.has(name)) || ASSET_LIST_ROUTE.test(src));

const scan = (): string[] =>
  listSourceFiles(['.tsx'])
    .filter((rel) => !rel.startsWith('components/shared/list/'))
    .filter((rel) => drawsAssetTable(stripComments(readFileSync(join(WEB_SRC, rel), 'utf8'))));

const baseline = readBaseline(NAME).map((line) => {
  const m = /^(\S+)\s+\|\s+(\S.*)$/.exec(line);
  if (!m) throw new Error(`baselines/${NAME}.txt: bad line "${line}". Format: path | <reason>`);
  return m[1]!;
});

describe(NAME, () => {
  it('has no network asset table outside the baseline, and no stale entry in it', () => {
    const found = scan();
    expect(
      found.filter((rel) => !baseline.includes(rel)),
      'New hand-drawn list of network assets. Mount NetworkAssetListView ' +
        '(apps/web/src/components/networkAssets/NetworkAssetListView.tsx) instead of drawing rows. See docs/agents/ui-coherence.md section 7.',
    ).toEqual([]);
    expect(
      baseline.filter((rel) => !found.includes(rel)),
      `These files no longer draw a table with network asset types. Delete them from apps/web/src/lib/__tests__/baselines/${NAME}.txt.`,
    ).toEqual([]);
  }, 30_000);

  it('has a sorted baseline without a duplicate', () => {
    expect(baseline).toEqual([...new Set(baseline)].sort());
  });

  it.each([
    ['a table with the asset type', "import type { DiscoveredAsset } from '../networkAssets/assetTypes';\nconst t = <table><tbody /></table>;"],
    ['cards of the shared row type', "import { type NetworkAssetListRow } from '@breeze/shared';\nconst c = rows.map((row) => <DataCard key={row.id} />);"],
    ['a table of printers', "import type { PrinterFleetRow } from '@breeze/shared';\nconst t = <table />;"],
    ['a table of the answer with the printers', "import type { PrinterFleetResponse } from '@breeze/shared';\nconst t = <table />;"],
    ['the read of the shared list', "const r = await fetchWithAuth('/network/assets');\nconst t = <table />;"],
    ['the read of Discovery', 'const r = await fetchWithAuth(`/discovery/assets?orgId=${orgId}`);\nconst t = <table />;'],
    ['the read of Monitoring', 'const r = await fetchWithAuth(`/monitoring/assets${query}`);\nconst t = <table />;'],
    ['the read of all printers', "const r = await fetchWithAuth('/monitoring/printers');\nconst t = <table />;"],
    ['the read of Printers', 'const r = await fetchWithAuth(`/monitoring/printers?${params}`);\nconst t = <table />;'],
  ])('finds %s', (_what, source) => expect(drawsAssetTable(stripComments(source))).toBe(true));

  it.each([
    ['the types without a table', "import type { DiscoveredAsset } from '../networkAssets/assetTypes';\nconst a = 1;"],
    ['a table beside the read of one asset', 'const r = await fetchWithAuth(`/discovery/assets/${id}`);\nconst t = <table />;'],
    ['a table with a link to a page', "const a = <a href='/monitoring/printers' />;\nconst t = <table />;"],
    ['a comment', "// import type { DiscoveredAsset } from './x';\nconst t = <table />;"],
  ])('leaves %s alone', (_what, source) => expect(drawsAssetTable(stripComments(source))).toBe(false));
});
