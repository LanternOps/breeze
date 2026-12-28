import { describe, expect, it, vi } from 'vitest';

import type { MsrcRecord } from './msrcClient';
import { windowsOsFacts } from './windowsOsFacts';

const record = (over: Partial<MsrcRecord>): MsrcRecord => ({
  cveId: 'CVE-2026-1', productName: 'Windows Server 2016', cpe: null, cvssScore: 7.8, cvssVector: null, severity: 'high',
  fixedBuild: '10.0.14393.9782', kbArticle: '5134786', updateSubType: 'Security Update', supersedes: '5131291', ...over,
});

describe('windowsOsFacts', () => {
  it('writes one fact for the full and the Server Core installation', () => {
    expect(windowsOsFacts([record({}), record({ productName: 'Windows Server 2016 (Server Core installation)' })])).toEqual([{
      cveId: 'CVE-2026-1', osLine: 'server-14393-x64', fixedVersion: '10.0.14393.9782', updateKind: 'cumulative',
      kbArticle: 'KB5134786', supersedesKb: 'KB5131291', productName: 'Windows Server 2016',
    }]);
  });

  it('keeps the hotpatch beside the normal update', () => {
    const product = { productName: 'Windows Server 2025' };
    const facts = windowsOsFacts([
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
      expect(windowsOsFacts(records).map((f) => f.updateKind)).toEqual(['cumulative']);
    }
  });

  it('leaves out servicing stack updates, other products and records without a build', () => {
    expect(windowsOsFacts([
      record({ fixedBuild: '10.0.14393.9773', updateSubType: 'Servicing Stack Update' }),
      record({ productName: 'Microsoft Office LTSC 2024 for 64-bit editions', fixedBuild: '16.0.17932.1' }),
      record({ fixedBuild: null }),
    ])).toEqual([]);
  });

  it('logs a SubType of a Windows build that it does not know, and no other', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(windowsOsFacts([
      record({ updateSubType: 'Quality Update' }),
      record({ updateSubType: 'Quality Update', cveId: 'CVE-2026-2' }),
      record({ updateSubType: null }),
      record({ updateSubType: 'Servicing Stack Update' }),
      record({ updateSubType: 'CBL-Mariner', productName: 'CBL Mariner 2.0 x64', fixedBuild: '1.2.3-1' }),
    ])).toEqual([]);
    expect(warn.mock.calls).toEqual([[expect.any(String), { 'Quality Update': 2, '(none)': 1 }]]);
    warn.mockRestore();
  });

  it('keeps no KB when the text is not one', () => {
    const [fact] = windowsOsFacts([record({ kbArticle: 'Release Notes', supersedes: null })]);
    expect(fact).toMatchObject({ kbArticle: null, supersedesKb: null });
  });
});
