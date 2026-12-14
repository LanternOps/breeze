/**
 * Guard: no new hand-drawn list of devices (spec section 3.15).
 * A device list mounts DeviceListView (components/devices/list/DeviceListView.tsx).
 *
 * Flags a non-test .tsx outside components/shared/list/ that BOTH draws rows
 * (<table, <tbody, or <DataCard inside a .map() ) AND reads a device row source
 * (imports fetchAllDevices or the Device / DeviceSummary / DeviceRow types, or
 * calls a device-list endpoint). Lexical, so it can be fooled; it exists to make
 * the shared component the obvious path, not to prove compliance.
 *
 * Baseline: baselines/no-new-device-tables.txt, one `path | <group>: <reason>`
 * per line, sorted by path. Group A and B entries must shrink and never grow;
 * C and D are permanent exceptions with a reason.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listSourceFiles, readBaseline, stripComments, WEB_SRC } from './uiCoherenceGuard';

const DEVICE_TYPE_NAMES = new Set(['Device', 'DeviceSummary', 'DeviceRow']);

const DEVICE_ENDPOINT =
  /\/devices\?|\/devices\/query|\/device-groups\/[^\n]*?\/devices|\/software-inventory\/[^\n]*?\/devices|\/patches\/compliance/;

function drawsRows(src: string): boolean {
  return /<table\b|<tbody\b/.test(src) || /\.map\s*\([\s\S]{0,2000}?<DataCard\b/.test(src);
}

function importedNames(src: string): string[] {
  const names: string[] = [];
  for (const m of src.matchAll(/\bimport\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from/g)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim();
      if (name) names.push(name);
    }
  }
  return names;
}

function readsDeviceRows(src: string): boolean {
  if (/\bimport\b[^;]*\bfetchAllDevices\b/.test(src)) return true;
  if (importedNames(src).some((n) => DEVICE_TYPE_NAMES.has(n))) return true;
  return DEVICE_ENDPOINT.test(src);
}

/** True when the comment-stripped source draws device rows by hand. */
export function drawsDeviceTable(strippedSource: string): boolean {
  return drawsRows(strippedSource) && readsDeviceRows(strippedSource);
}

const exempt = (rel: string) => rel.startsWith('components/shared/list/') || !rel.endsWith('.tsx');

function scan(): string[] {
  return listSourceFiles(['.tsx'])
    .filter((rel) => !exempt(rel))
    .filter((rel) => drawsDeviceTable(stripComments(readFileSync(join(WEB_SRC, rel), 'utf8'))));
}

interface Entry {
  path: string;
  group: string;
  reason: string;
}

function parseBaseline(): Entry[] {
  return readBaseline('no-new-device-tables').map((line) => {
    const m = /^(\S+)\s+\|\s+([ABCD]):\s+(.+)$/.exec(line);
    if (!m) throw new Error(`baselines/no-new-device-tables.txt: bad line "${line}". Format: path | <A|B|C|D>: <reason>`);
    return { path: m[1], group: m[2], reason: m[3] };
  });
}

// Group A and B entries today. A baseline may drop entries from this set; it may not add one.
const PINNED_AB = [
  'components/devices/FleetPostureReport.tsx',
  'components/devices/PartnerGroupDetails.tsx',
  'components/patches/PatchComplianceView.tsx',
  'components/software/DeviceDrawer.tsx',
];

describe('no-new-device-tables', () => {
  const entries = parseBaseline();
  const baselinePaths = entries.map((e) => e.path);

  it('has no new device table outside the baseline', () => {
    const fresh = scan().filter((f) => !baselinePaths.includes(f));
    expect(
      fresh,
      `New hand-drawn list of devices. Mount DeviceListView (apps/web/src/components/devices/list/DeviceListView.tsx) ` +
        `instead of drawing rows. See docs/agents/ui-coherence.md section 7. Do not add to the baseline.`,
    ).toEqual([]);
  }, 30_000);

  it('has no stale baseline entry', () => {
    const found = new Set(scan());
    const stale = baselinePaths.filter((p) => !found.has(p));
    expect(
      stale,
      'These files no longer draw a device table. Delete them from apps/web/src/lib/__tests__/baselines/no-new-device-tables.txt.',
    ).toEqual([]);
  }, 30_000);

  it('is sorted, has no duplicate path and tags every entry with a reason', () => {
    expect(baselinePaths).toEqual([...baselinePaths].sort());
    expect(new Set(baselinePaths).size).toBe(baselinePaths.length);
  });

  it('gains no group A or B entry', () => {
    const ab = entries.filter((e) => e.group === 'A' || e.group === 'B').map((e) => e.path);
    const added = ab.filter((p) => !PINNED_AB.includes(p));
    expect(added, 'A group A or B page must move onto DeviceListView, not join the baseline.').toEqual([]);
  });

  it('reports candidates the rule misses (report only)', () => {
    const flagged = new Set(scan());
    const candidates = listSourceFiles(['.tsx'])
      .filter((rel) => !exempt(rel) && !flagged.has(rel))
      .filter((rel) => /\.map\s*\([\s\S]{0,2000}?(?:hostname|deviceName)/.test(stripComments(readFileSync(join(WEB_SRC, rel), 'utf8'))));
    // eslint-disable-next-line no-console
    console.info(`[no-new-device-tables] ${candidates.length} candidate file(s) map hostname/deviceName but are not flagged:\n  ${candidates.join('\n  ')}`);
    expect(Array.isArray(candidates)).toBe(true);
  }, 30_000);

  it('matcher is not vacuous (fixtures)', () => {
    const table = `import { fetchAllDevices } from '@/lib/devicesFetch';\nexport const A = () => <table><tbody /></table>;`;
    expect(drawsDeviceTable(stripComments(table))).toBe(true);
    const commented = `// import { fetchAllDevices } from '@/lib/devicesFetch';\nexport const A = () => <table><tbody /></table>;`;
    expect(drawsDeviceTable(stripComments(commented))).toBe(false);
    const typeOnly = `import type { Device } from './types';\nconst x = items.map((d) => <DataCard key={d.id} />);`;
    expect(drawsDeviceTable(stripComments(typeOnly))).toBe(true);
    const endpoint = "const r = await fetchWithAuth(`/device-groups/${id}/devices`);\nconst t = <table />;";
    expect(drawsDeviceTable(stripComments(endpoint))).toBe(true);
    expect(drawsDeviceTable(stripComments(`import { Device } from './x';\nconst a = 1;`))).toBe(false);
  });
});
