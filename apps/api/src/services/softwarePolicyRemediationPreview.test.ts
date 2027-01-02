import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ db: {} }));
import {
  confirmedRemediationTitles,
  implicitRemediationConditions,
  leaveOutManagedTitles,
  MAX_REMEDIATION_TARGETS_BYTES,
  MAX_REMEDIATION_TITLES,
  MAX_REMEDIATION_TITLES_PER_DEVICE,
  remediationTargets,
  REMEDIATION_PREVIEW_SAMPLE_DEVICES,
  REMEDIATION_PREVIEW_TOP_SOFTWARE,
  summarizeRemediationTargets,
} from './softwarePolicyRemediationPreview';

const dev = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

describe('summarizeRemediationTargets (#3616)', () => {
  it('counts only devices with at least one unauthorized item as uninstall targets', () => {
    const summary = summarizeRemediationTargets([
      {
        deviceId: dev(1),
        hostname: 'alpha',
        violations: [{ type: 'unauthorized', software: { name: 'Zoom', version: '5.1' } }],
      },
      {
        // A `missing`-only row is a violation but the uninstall worker does
        // nothing for it — it must not inflate the blast radius or the target set.
        deviceId: dev(2),
        hostname: 'bravo',
        violations: [{ type: 'missing', rule: { name: 'Chrome' } }],
      },
    ]);

    expect(summary.deviceIds).toEqual([dev(1)]);
    expect(summary.deviceCount).toBe(1);
    expect(summary.uninstallCount).toBe(1);
  });

  it('leaves the Breeze agent and Breeze Assist out of the count, the list and the samples, as the job does', () => {
    const summary = summarizeRemediationTargets([
      { deviceId: dev(1), hostname: 'alpha', violations: [
        { type: 'unauthorized', software: { name: ' Breeze Agent ', version: '1.0' } },
        { type: 'unauthorized', software: { name: 'Zoom', version: '5.1' } },
      ] },
      { deviceId: dev(2), hostname: 'bravo', violations: [{ type: 'unauthorized', software: { name: 'Breeze Helper' } }] },
    ]);

    expect(summary).toMatchObject({ deviceIds: [dev(1)], deviceCount: 1, uninstallCount: 1, softwareDistinctCount: 1 });
    expect(summary.software).toEqual([{ name: 'Zoom', deviceCount: 1 }]);
    expect(summary.sampleDevices.map((d) => d.uninstalls)).toEqual([[{ name: 'Zoom', version: '5.1' }]]);
  });

  it('dedupes a device\'s repeated (name, version) exactly like the worker does', () => {
    const summary = summarizeRemediationTargets([
      {
        deviceId: dev(1),
        hostname: 'alpha',
        violations: [
          { type: 'unauthorized', software: { name: 'Zoom', version: '5.1' } },
          { type: 'unauthorized', software: { name: ' zoom ', version: '5.1' } },
          { type: 'unauthorized', software: { name: 'Zoom', version: '5.2' } },
          { type: 'unauthorized', software: { name: '   ' } },
        ],
      },
    ]);

    expect(summary.uninstallCount).toBe(2);
    expect(summary.sampleDevices[0]!.uninstalls).toEqual([
      { name: 'Zoom', version: '5.1' },
      { name: 'Zoom', version: '5.2' },
    ]);
  });

  it('aggregates software across devices by name, most-affected first', () => {
    const summary = summarizeRemediationTargets([
      { deviceId: dev(1), hostname: 'a', violations: [
        { type: 'unauthorized', software: { name: 'Zoom', version: '1' } },
        { type: 'unauthorized', software: { name: 'Steam' } },
      ] },
      { deviceId: dev(2), hostname: 'b', violations: [
        { type: 'unauthorized', software: { name: 'zoom', version: '2' } },
      ] },
    ]);

    expect(summary.software).toEqual([
      { name: 'Zoom', deviceCount: 2 },
      { name: 'Steam', deviceCount: 1 },
    ]);
    expect(summary.softwareDistinctCount).toBe(2);
  });

  it('bounds the sample and the software list but keeps every target id', () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({
      deviceId: dev(i + 1),
      hostname: `host-${i}`,
      violations: [{ type: 'unauthorized', software: { name: `App ${i}` } }],
    }));
    const summary = summarizeRemediationTargets(rows);

    expect(summary.deviceIds).toHaveLength(40);
    expect(summary.sampleDevices).toHaveLength(REMEDIATION_PREVIEW_SAMPLE_DEVICES);
    expect(summary.software).toHaveLength(REMEDIATION_PREVIEW_TOP_SOFTWARE);
    expect(summary.softwareDistinctCount).toBe(40);
  });

  it('tolerates non-array / malformed violations without throwing', () => {
    const summary = summarizeRemediationTargets([
      { deviceId: dev(1), hostname: 'a', violations: null },
      { deviceId: dev(2), hostname: 'b', violations: [null, 'x', { type: 'unauthorized' }] as unknown[] },
    ]);
    expect(summary.deviceCount).toBe(0);
    expect(summary.deviceIds).toEqual([]);
  });

  it('collapses a device that appears on two rows into one target', () => {
    const summary = summarizeRemediationTargets([
      { deviceId: dev(1), hostname: 'a', violations: [{ type: 'unauthorized', software: { name: 'X' } }] },
      { deviceId: dev(1), hostname: 'a', violations: [{ type: 'unauthorized', software: { name: 'Y' } }] },
    ]);
    expect(summary.deviceIds).toEqual([dev(1)]);
    expect(summary.uninstallCount).toBe(2);
  });
});

describe('implicitRemediationConditions', () => {
  it('returns null (no devices) for an empty site allowlist, never an unrestricted set', () => {
    expect(implicitRemediationConditions('p', undefined, [], ['c'])).toBeNull();
  });

  it('adds the tenant filter and the site ceiling when given', () => {
    const orgCondition = { fake: 'org' } as never;
    expect(implicitRemediationConditions('p', undefined, null, ['c'])).toHaveLength(3);
    expect(implicitRemediationConditions('p', orgCondition, null, ['c'])).toHaveLength(4);
    expect(implicitRemediationConditions('p', orgCondition, ['d'], ['c'])).toHaveLength(5);
  });

  it('returns null when the policy covers no device, whatever the caller may reach', () => {
    expect(implicitRemediationConditions('p', undefined, null, [])).toBeNull();
    expect(implicitRemediationConditions('p', undefined, ['d'], [])).toBeNull();
  });
});

describe('remediationTargets (#15436)', () => {
  const finding = (name: string, version?: string | null, vendor?: string | null) => ({ type: 'unauthorized', software: { name, version, vendor } });
  const rowsOf = (devices: number, titles: number, name = (n: number) => `App ${n}`) => Array.from({ length: devices }, (_, d) => ({
    deviceId: dev(d + 1), hostname: `h${d}`, violations: Array.from({ length: titles }, (_unused, n) => finding(name(n), '1.0', 'Acme')),
  }));

  it('targets has every device and every title with its vendor', () => {
    const rows = [
      { deviceId: dev(1), hostname: 'a', violations: [finding(' Zoom ', '5.1', 'Zoom Inc'), finding('Steam'), { type: 'missing', rule: { name: 'Chrome' } }, finding('Breeze Agent', '1')] },
      { deviceId: dev(2), hostname: 'b', violations: [{ type: 'missing', rule: { name: 'Chrome' } }] },
      ...rowsOf(12, 3).map((row, n) => ({ ...row, deviceId: dev(n + 10) })),
    ];
    const result = remediationTargets(rows);
    expect(result.targets[0]).toEqual({ deviceId: dev(1), titles: [
      { name: 'Zoom', vendor: 'Zoom Inc', version: '5.1' },
      { name: 'Steam', vendor: null, version: null },
    ] });
    expect(result.targets.map((target) => target.deviceId)).toEqual(summarizeRemediationTargets(rows).deviceIds);
    expect(result).toMatchObject({ targetsCapped: false, titleCount: 2 + 12 * 3 });
  });

  it('names two vendors of one name and version, and one title for two spellings', () => {
    const [target] = remediationTargets([{ deviceId: dev(1), hostname: 'a', violations: [
      finding('Zoom', '5', 'A'), finding(' zoom', '5', 'a '), finding('Zoom', '5', 'B'),
    ] }]).targets;
    expect(target!.titles.map((title) => title.vendor)).toEqual(['A', 'B']);
  });

  it.each([
    ['titles of one device', 1, MAX_REMEDIATION_TITLES_PER_DEVICE, 1, MAX_REMEDIATION_TITLES_PER_DEVICE + 1],
    ['titles of all devices', 500, MAX_REMEDIATION_TITLES / 500, 500, MAX_REMEDIATION_TITLES / 500 + 1],
  ])('above a cap it says so: %s', (_case, devices, titles, moreDevices, moreTitles) => {
    const at = remediationTargets(rowsOf(devices, titles));
    expect(at).toMatchObject({ targetsCapped: false, titleCount: devices * titles });
    expect(at.targets).toHaveLength(devices);
    // No part of the list: a list that is cut would read as the whole order.
    expect(remediationTargets(rowsOf(moreDevices, moreTitles))).toEqual({ targets: [], targetsCapped: true, titleCount: moreDevices * moreTitles });
  });

  it('never offers more than the remediate route accepts', () => {
    const large = remediationTargets(rowsOf(20, 1000, (n) => `${n} ${'\u4e00'.repeat(400)}`));
    expect(large).toMatchObject({ targets: [], targetsCapped: true, titleCount: 20_000 });
    const most = remediationTargets(rowsOf(500, 40, (n) => `Application with a long name for everybody ${n}`));
    expect(most.targetsCapped).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(most.targets))).toBeLessThan(MAX_REMEDIATION_TARGETS_BYTES);
  });
});

describe('confirmedRemediationTitles (#15436)', () => {
  const title = (name: string, version: string | null = '1', vendor: string | null = null) => ({ name, vendor, version });

  it('keeps the finding of each confirmed title, in the words of the finding, and drops the rest', () => {
    expect(confirmedRemediationTitles([title('Zoom', '5', 'Acme'), title('Steam')], [title(' ZOOM', '5 ', 'acme'), title('Zoom', '6', 'Acme'), title('Gone')]))
      .toEqual([title('Zoom', '5', 'Acme')]);
  });

  it('an empty confirmation covers nothing', () => {
    expect(confirmedRemediationTitles([title('Zoom')], [])).toEqual([]);
  });

  it('an empty vendor and none are the same; another vendor is not', () => {
    expect(confirmedRemediationTitles([title('Zoom')], [title('Zoom', '1', '')])).toHaveLength(1);
    expect(confirmedRemediationTitles([title('Zoom')], [title('Zoom', '1', 'Acme')])).toEqual([]);
  });
});

describe('leaveOutManagedTitles (#15438)', () => {
  const finding = (name: string) => ({ type: 'unauthorized', software: { name, version: '1.0', vendor: 'V' } });
  const rows = [
    { deviceId: dev(1), hostname: 'a', violations: [finding('Guard Agent'), finding('Toolbar'), { type: 'missing', rule: { name: 'Guard Agent' } }] },
    { deviceId: dev(2), hostname: 'b', violations: [finding('Guard Agent')] },
    { deviceId: dev(3), hostname: 'c', violations: null },
  ];
  const guard = (title: { name?: string | null } | null | undefined) => title?.name === 'Guard Agent';

  it('names the managed titles of the devices that have one, and keeps them out of targets and counts', () => {
    const result = leaveOutManagedTitles(rows, new Map([[dev(1), guard]]));
    expect(result.managedByBreeze).toEqual([{ deviceId: dev(1), titles: [{ name: 'Guard Agent', version: '1.0', vendor: 'V' }] }]);
    expect(remediationTargets(result.rows).targets.map(({ deviceId, titles }) => [deviceId, titles.map((t) => t.name)]))
      .toEqual([[dev(1), ['Toolbar']], [dev(2), ['Guard Agent']]]);
    expect(summarizeRemediationTargets(result.rows)).toMatchObject({ deviceCount: 2, uninstallCount: 2 });
    // The rows that were read are as they were: the finding stays.
    expect(rows[0]!.violations).toHaveLength(3);
  });

  it('changes nothing without a managed title', () => {
    expect(leaveOutManagedTitles(rows, new Map())).toEqual({ rows, managedByBreeze: [] });
  });
});
