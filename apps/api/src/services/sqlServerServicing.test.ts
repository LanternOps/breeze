import { describe, expect, it } from 'vitest';

import { installedSqlServer, readSqlServerBuild, sqlServerFixApplies, sqlServerRelease, uncheckedSqlServers } from './sqlServerServicing';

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
    expect(installedSqlServer('Microsoft SQL Server 2022 instance MSSQLSERVER', '16.0.4335.5')).toEqual({ release: '2022', track: 'cu' });
  });

  it('reads LocalDB, whose version is its patch level', () => {
    expect(installedSqlServer('Microsoft SQL Server 2019 LocalDB ', '15.0.2220.5')).toEqual({ release: '2019', track: 'gdr' });
  });

  it.each([
    ['an entry that keeps the version of the installation', 'Microsoft SQL Server 2019 T-SQL Language Service', '15.0.2000.5'],
    ['no version', 'Microsoft SQL Server 2019 LocalDB', null],
    ['a version of another release', 'Microsoft SQL Server 2019 LocalDB', '16.0.1230.4'],
    ['another program', 'SQL Server Management Studio', '16.0.1230.4'],
  ])('null for %s', (_what, name, version) => expect(installedSqlServer(name, version)).toBeNull());
});

it('a fix counts only for its own release and track', () => {
  const installed = { release: '2019', track: 'gdr' } as const;
  const fix = (productName: string, fixedBuild: string) => sqlServerFixApplies(installed, { productName, fixedBuild });
  expect(fix('Microsoft SQL Server 2019 for x64-based Systems (GDR)', '15.0.2220.5')).toBe(true);
  expect(fix('Microsoft SQL Server 2019 for x64-based Systems (CU32)', '15.0.4520.7')).toBe(false);
  expect(fix('Microsoft SQL Server 2022 for x64-based Systems (GDR)', '16.0.1230.4')).toBe(false);
  expect(fix('Microsoft ODBC Driver 17 for SQL Server', '15.0.2220.5')).toBe(false);
});

describe('uncheckedSqlServers', () => {
  const row = (name: string, version: string | null = null) => ({ name, version });
  it('names a full installation when the agent does not list its instance', () => {
    expect(uncheckedSqlServers([row('Microsoft SQL Server 2019 (64-bit)'), row('Microsoft SQL Server 2019 T-SQL Language Service', '15.0.2000.5')]))
      .toEqual(['Microsoft SQL Server 2019 (64-bit)']);
  });
  it('names nothing when the instance shows its patch level', () => {
    expect(uncheckedSqlServers([row('Microsoft SQL Server 2019 (64-bit)'), row('Microsoft SQL Server 2019 instance SQLEXPRESS', '15.0.2220.5')])).toEqual([]);
  });
  it('names an instance without a patch level, or with a build of an old release', () => {
    expect(uncheckedSqlServers([
      row('Microsoft SQL Server 2014 instance OLD', '12.0.6449.1'),
      row('Microsoft SQL Server 2022 instance A'),
      row('Microsoft SQL Server 2022 (64-bit)'),
    ])).toEqual(['Microsoft SQL Server 2014 instance OLD', 'Microsoft SQL Server 2022 instance A']);
  });
  it('LocalDB and tools are no full installation', () => {
    expect(uncheckedSqlServers([row('Microsoft SQL Server 2019 LocalDB', '15.0.2220.5'), row('SQL Server Management Studio', '20.2')])).toEqual([]);
  });
});
