import { describe, expect, it, vi } from 'vitest';

import type { MsrcRecord } from './msrcClient';
import { windowsOsFacts } from './windowsOsFacts';

const record = (over: Partial<MsrcRecord>): MsrcRecord => ({
  cveId: 'CVE-2026-1', productName: 'Windows Server 2016', cpe: null, cvssScore: 7.8, cvssVector: null, severity: 'high',
  fixedBuild: '10.0.14393.9782', kbArticle: '5134786', updateSubType: 'Security Update', supersedes: '5131291', ...over,
});

describe('windowsOsFacts', () => {
  it('writes one fact for the full and the Server Core installation', () => {
    expect(windowsOsFacts([record({}), record({ productName: 'Windows Server 2016 (Server Core installation)' })]).facts).toEqual([{
      cveId: 'CVE-2026-1', osLine: 'server-14393-x64', fixedVersion: '10.0.14393.9782', updateKind: 'cumulative',
      kbArticle: 'KB5134786', supersedesKb: 'KB5131291', productName: 'Windows Server 2016',
    }]);
  });

  it('keeps the hotpatch beside the normal update', () => {
    const product = { productName: 'Windows Server 2025' };
    const { facts } = windowsOsFacts([
      record({ ...product, fixedBuild: '10.0.26100.34029' }),
      record({ ...product, fixedBuild: '10.0.26100.33917', updateSubType: 'Security Hotpatch Update' }),
    ]);
    expect(facts.map((f) => [f.fixedVersion, f.updateKind])).toEqual([
      ['10.0.26100.34029', 'cumulative'], ['10.0.26100.33917', 'standalone'],
    ]);
  });

  it('one build under two kinds is the cumulative one, in any order', () => {
    const both = [record({ updateSubType: 'Security Only' }), record({})];
    for (const records of [both, [...both].reverse()]) {
      expect(windowsOsFacts(records).facts.map((f) => f.updateKind)).toEqual(['cumulative']);
    }
  });

  it('leaves out servicing stack updates, other products and records without a build', () => {
    expect(windowsOsFacts([
      record({ fixedBuild: '10.0.14393.9773', updateSubType: 'Servicing Stack Update' }),
      record({ productName: 'Microsoft Office LTSC 2024 for 64-bit editions', fixedBuild: '16.0.17932.1' }),
      record({ fixedBuild: null }),
      record({ productName: 'Windows Server 2012 R2', fixedBuild: '6.3.9600.22000' }),
      record({ productName: 'Windows HLK for Windows 11, version 24H2', fixedBuild: '10.0.26100.1' }),
    ])).toEqual({ facts: [], incompleteCveIds: new Set() });
  });

  it('logs a SubType of a Windows build that it does not know, and no other', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(windowsOsFacts([
      record({ updateSubType: 'Quality Update' }),
      record({ updateSubType: 'Quality Update', cveId: 'CVE-2026-2' }),
      record({ updateSubType: null }),
      record({ updateSubType: 'Servicing Stack Update' }),
      record({ updateSubType: 'CBL-Mariner', productName: 'CBL Mariner 2.0 x64', fixedBuild: '1.2.3-1' }),
    ])).toEqual({ facts: [], incompleteCveIds: new Set(['CVE-2026-1', 'CVE-2026-2']) });
    expect(warn.mock.calls).toEqual([[expect.any(String), { 'Quality Update': 2, '(none)': 1 }]]);
    warn.mockRestore();
  });

  it.each([
    ['a product without a name', 'ProductID 12345', '10.0.26100.34029'],
    ['a new spelling of a Windows name', 'Windows 11 26H2 (x64)', '10.0.28000.1100'],
    ['a new spelling of a build', 'Windows Server 2016', '14393.9782'],
  ])('%s: no fact, but its CVE is incomplete', (_what, productName, fixedBuild) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { facts, incompleteCveIds } = windowsOsFacts([record({}), record({ productName, fixedBuild }), record({ cveId: 'CVE-2026-2' })]);
    expect(facts.map((f) => f.cveId)).toEqual(['CVE-2026-1', 'CVE-2026-2']);
    expect([...incompleteCveIds]).toEqual(['CVE-2026-1']);
    expect(warn.mock.calls).toEqual([[expect.any(String), { [`${productName} ${fixedBuild}`]: 1 }]]);
    warn.mockRestore();
  });

  it('keeps no KB when the text is not one', () => {
    const [fact] = windowsOsFacts([record({ kbArticle: 'Release Notes', supersedes: null })]).facts;
    expect(fact).toMatchObject({ kbArticle: null, supersedesKb: null });
  });
});
