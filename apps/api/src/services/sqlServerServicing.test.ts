import { describe, expect, it } from 'vitest';

import {
  hasSqlServerFix, highestBuildPerCu, installedSqlServer, readSqlServerBuild, sqlServerFixApplies, sqlServerRelease, uncheckedSqlServers,
} from './sqlServerServicing';

const program = (name: string, version: string | null = null) => ({ name, version });
const instance = (name: string, version: string | null = null) => ({ name, version, kind: 'sql_server_instance' });

describe('readSqlServerBuild', () => {
  // Product names and builds from the MSRC documents.
  it.each([
    ['13.0.6500.1', '2016', 'gdr'], ['13.0.7075.5', '2016', 'cu'],
    ['14.0.2160.6', '2017', 'gdr'], ['14.0.3580.5', '2017', 'cu'],
    ['15.0.2220.5', '2019', 'gdr'], ['15.0.4520.7', '2019', 'cu'],
    ['16.0.1230.4', '2022', 'gdr'], ['16.0.4335.5', '2022', 'cu'],
    ['17.0.1165.4', '2025', 'gdr'], ['17.0.5075.4', '2025', 'cu'],
    // As one document writes it, with a tab and a line break in front.
    ['\t\n16.0.4200.1', '2022', 'cu'],
  ])('%s is SQL Server %s, track %s', (version, release, track) => {
    expect(readSqlServerBuild(version)).toEqual({ release, track });
  });

  it.each(['12.0.6449.1', '13.0.5026.0', '10.50.6785.2', '18.7.0004.0', '15.0', '', 'x'])('%j is not readable', (version) => {
    expect(readSqlServerBuild(version)).toBeNull();
  });
});

describe('sqlServerRelease', () => {
  it.each([
    ['Microsoft SQL Server 2019 for x64-based Systems (GDR)', '2019'],
    ['Microsoft SQL Server 2025 for x64-based Systems CU10', '2025'],
    ['Microsoft SQL Server 2016 for x64-based Systems Service Pack 3 Azure Connect Feature Pack', '2016'],
    ['Microsoft OLE DB Driver 19 for SQL Server', null],
    ['SQL Server Management Studio 22', null],
    ['Azure Arc SQL Server Extension', null],
  ])('%s: %s', (name, release) => expect(sqlServerRelease(name)).toBe(release));
});

describe('installedSqlServer', () => {
  it('reads the row of an instance', () => {
    expect(installedSqlServer(instance('Microsoft SQL Server 2022 instance MSSQLSERVER', '16.0.4335.5'))).toEqual({ release: '2022', track: 'cu' });
  });

  it('reads LocalDB, whose version is its patch level', () => {
    expect(installedSqlServer(program('Microsoft SQL Server 2019 LocalDB ', '15.0.2220.5'))).toEqual({ release: '2019', track: 'gdr' });
  });

  it.each([
    ['an entry that keeps the version of the installation', program('Microsoft SQL Server 2019 T-SQL Language Service', '15.0.2000.5')],
    ['no version', program('Microsoft SQL Server 2019 LocalDB')],
    ['a version of another release', program('Microsoft SQL Server 2019 LocalDB', '16.0.1230.4')],
    ['another program', program('SQL Server Management Studio', '16.0.1230.4')],
    ['a program that only has the name of an instance row', program('Microsoft SQL Server 2022 instance X', '16.0.4335.5')],
  ])('null for %s', (_what, row) => expect(installedSqlServer(row)).toBeNull());
});

it('a fix counts only for its own release and track', () => {
  const installed = { release: '2019', track: 'gdr' } as const;
  const fix = (productName: string, fixedBuild: string) => sqlServerFixApplies(installed, { productName, fixedBuild });
  expect(fix('Microsoft SQL Server 2019 for x64-based Systems (GDR)', '15.0.2220.5')).toBe(true);
  expect(fix('Microsoft SQL Server 2019 for x64-based Systems (CU32)', '15.0.4520.7')).toBe(false);
  expect(fix('Microsoft SQL Server 2022 for x64-based Systems (GDR)', '16.0.1230.4')).toBe(false);
  expect(fix('Microsoft ODBC Driver 17 for SQL Server', '15.0.2220.5')).toBe(false);
});

// CVE-2026-67645, as MSRC lists it.
describe('hasSqlServerFix: several fixed builds in the CU track', () => {
  const fix = (cu: string, fixedBuild: string) => ({ productName: `Microsoft SQL Server 2022 for x64-based Systems (${cu})`, fixedBuild });
  const fixes = [fix('CU 26', '16.0.4275.2'), fix('CU27', '16.0.4305.5')];
  const known = highestBuildPerCu([...fixes, fix('CU27', '16.0.4315.2'), fix('CU28', '16.0.4335.5')]);

  it.each([
    ['CU 26 without its fix', '16.0.4260.1', false],
    ['CU 26 with its fix', '16.0.4275.2', true],
    ['CU 27 without its fix', '16.0.4295.3', false],
    ['CU 27 with its fix', '16.0.4305.5', true],
    ['a later update', '16.0.4315.2', true],
    ['CU 28', '16.0.4325.4', true],
  ])('%s', (_what, build, expected) => expect(hasSqlServerFix(build, fixes, known)).toBe(expected));

  it('a later update of CU 26 that MSRC names has the fix as well', () => {
    const later = highestBuildPerCu([...fixes, fix('CU26', '16.0.4280.1')]);
    expect(hasSqlServerFix('16.0.4280.1', fixes, later)).toBe(true);
    expect(hasSqlServerFix('16.0.4280.1', fixes, known)).toBe(false);
  });

  it('two builds of the same CU: the higher one counts', () => {
    const cu31 = [
      { productName: 'Microsoft SQL Server 2017 for x64-based Systems (CU 31)', fixedBuild: '14.0.3550.4' },
      { productName: 'Microsoft SQL Server 2017 for x64-based Systems (CU31)', fixedBuild: '14.0.3570.2' },
    ];
    expect(hasSqlServerFix('14.0.3560.2', cu31, highestBuildPerCu(cu31))).toBe(false);
    expect(hasSqlServerFix('14.0.3570.2', cu31, highestBuildPerCu(cu31))).toBe(true);
  });

  it('the GDR track has no CU: one build decides', () => {
    const gdr = [{ productName: 'Microsoft SQL Server 2022 for x64-based Systems (GDR)', fixedBuild: '16.0.1200.5' }];
    expect(hasSqlServerFix('16.0.1190.1', gdr, new Map())).toBe(false);
    expect(hasSqlServerFix('16.0.1210.3', gdr, new Map())).toBe(true);
  });
});

describe('uncheckedSqlServers', () => {
  const names = (rows: Parameters<typeof uncheckedSqlServers>[0]) => uncheckedSqlServers(rows).map((server) => server.name);
  it('names a full installation when the agent does not list its instance', () => {
    expect(uncheckedSqlServers([program('Microsoft SQL Server 2019 (64-bit)'), program('Microsoft SQL Server 2019 T-SQL Language Service', '15.0.2000.5')]))
      .toEqual([{ name: 'Microsoft SQL Server 2019 (64-bit)', release: '2019' }]);
  });
  it('names 2008 R2', () => {
    expect(uncheckedSqlServers([program('Microsoft SQL Server 2008 R2 (64-bit)'), program('Microsoft SQL Server 2008 R2')]).map((server) => server.release))
      .toEqual(['2008', '2008']);
  });
  it('names nothing when the instance shows its patch level', () => {
    expect(names([program('Microsoft SQL Server 2019 (64-bit)'), instance('Microsoft SQL Server 2019 instance SQLEXPRESS', '15.0.2220.5')])).toEqual([]);
  });
  it('names an instance without a patch level, or with a build of an old release', () => {
    expect(names([
      instance('Microsoft SQL Server 2014 instance OLD', '12.0.6449.1'),
      instance('Microsoft SQL Server 2022 instance A'),
      program('Microsoft SQL Server 2022 (64-bit)'),
    ])).toEqual(['Microsoft SQL Server 2014 instance OLD', 'Microsoft SQL Server 2022 instance A']);
  });
  it('an instance whose release is not known has no release', () => {
    expect(uncheckedSqlServers([instance('Microsoft SQL Server instance X')])).toEqual([{ name: 'Microsoft SQL Server instance X', release: null }]);
  });
  it('LocalDB counts only without a readable version, tools never', () => {
    expect(names([program('Microsoft SQL Server 2019 LocalDB', '15.0.2220.5'), program('SQL Server Management Studio', '20.2')])).toEqual([]);
    expect(names([program('Microsoft SQL Server 2019 LocalDB')])).toEqual(['Microsoft SQL Server 2019 LocalDB']);
  });
});
