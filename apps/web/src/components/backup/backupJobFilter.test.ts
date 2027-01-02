import { describe, expect, it } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import { translateLegacyFilterKeys } from '../shared/filter/legacyFilterKeys';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { parseListHash } from '../shared/list/useListHashState';
import { JOB_STATUSES } from './backupJobFilterCatalog';
import {
  BACKUP_JOBS_HASH, backupJobFilterSupports, devicesOfJobs, jobListAcrossOrgSwitch, jobOfHash, jobsOfDeviceHash, keepListOnJobLink, matchesBackupJob,
} from './backupJobFilter';

type Entry = FilterConditionGroup['conditions'][number];
const and = (...conditions: Entry[]): FilterConditionGroup => ({ operator: 'AND', conditions });
const or = (...conditions: Entry[]): FilterConditionGroup => ({ operator: 'OR', conditions });
const status = (value: string): Entry => ({ field: 'status', operator: 'equals', value });
const statusIn = (...value: string[]): Entry => ({ field: 'status', operator: 'in', value });
const config = (value: string): Entry => ({ field: 'config', operator: 'equals', value });
const device = (value: string): Entry => ({ field: 'device', operator: 'equals', value });
const link = (filter: FilterConditionGroup) => `filters=${encodeListFilter(filter)}`;

const JOBS = [
  { id: 'run', deviceId: 'd-a', status: 'running', configName: 'Nightly', deviceName: 'Alpha', deviceHostname: 'al-01' },
  { id: 'bad', deviceId: 'd-b', status: 'failed', configName: 'Nightly', deviceName: 'Beta', deviceHostname: null },
  { id: 'ok', deviceId: 'd-c', status: 'completed', configName: 'Weekly, full', deviceName: 'Gamma', deviceHostname: 'zz-09' },
  { id: 'none', status: 'failed', configName: '--', deviceName: 'Delta' },
];
const shown = (filter: FilterConditionGroup | null, search = '') => JOBS.filter((j) => matchesBackupJob(j, { filter, search })).map((j) => j.id);

describe('which jobs the filter leaves', () => {
  it.each([
    ['nothing', null, '', ['run', 'bad', 'ok', 'none']],
    ['one status', and(status('failed')), '', ['bad', 'none']],
    ['several statuses', and(statusIn('running', 'completed')), '', ['run', 'ok']],
    ['a configuration', and(config('Nightly')), '', ['run', 'bad']],
    ['a status and a configuration', and(status('failed'), config('Nightly')), '', ['bad']],
    ['any of two', or(status('running'), config('Weekly, full')), '', ['run', 'ok']],
    ['a group in a group', and(config('Nightly'), or(status('failed'), status('completed'))), '', ['bad']],
    ['a device name', null, ' ALPHA ', ['run']],
    ['a hostname', null, 'zz-', ['ok']],
    ['a configuration name', null, 'weekly', ['ok']],
    ['a device', and(device('d-b')), '', ['bad']],
    ['a device and a status it does not have', and(device('d-b'), status('running')), '', []],
    ['any of a device and a status', or(device('d-a'), status('completed')), '', ['run', 'ok']],
    ['a filter and a search', and(status('failed')), 'delta', ['none']],
  ])('%s', (_name, filter, search, ids) => {
    expect(shown(filter as FilterConditionGroup | null, search as string)).toEqual(ids);
  });

  it('a configuration is its exact name, not a part of it', () => {
    expect(shown(and(config('Night')))).toEqual([]);
    expect(shown(and(config('nightly')))).toEqual([]);
  });
});

describe('the devices to choose from', () => {
  const ID = '11111111-1111-4111-8111-111111111111';
  const of = (deviceId: string | null, deviceName: string, deviceHostname: string | null = null) => ({ deviceId, deviceName, deviceHostname });

  it('are each device once, by name, with the hostname where it is another', () => {
    expect(devicesOfJobs([of('2', 'Web', 'srv-2'), of('1', 'db', 'db'), of('2', 'Web', 'srv-2'), of('3', 'Web', 'srv-3'), of(null, '--')])).toEqual([
      { id: '1', name: 'db' }, { id: '2', name: 'Web (srv-2)' }, { id: '3', name: 'Web (srv-3)' },
    ]);
  });
  it('have no name when the list shows a part of the id in its place', () => {
    expect(devicesOfJobs([of(ID, ID.slice(0, 8))])).toEqual([{ id: ID, name: null }]);
  });
});

describe('the link to the jobs of one device', () => {
  it('opens the job list with that device and nothing else', () => {
    const hash = `#${jobsOfDeviceHash('d-b')}`;
    expect(hash).toMatch(/^#overview&filters=[\w-]+$/);
    const { filter, search } = parseListHash(hash, { ...BACKUP_JOBS_HASH, knownTabs: ['overview'] });
    expect(search).toBe('');
    expect(shown(filter)).toEqual(['bad']);
    expect(backupJobFilterSupports('no')(filter!)).toEqual({ ok: true });
  });
});

describe('a condition with a value that is none', () => {
  it.each(['status', 'config', 'device'].flatMap((field) => ['equals', 'in'].flatMap((operator) =>
    [undefined, null, 7, true, {}, 'running', 'Nightly and more', []].map((value) => [field, operator, value] as const),
  )))('%s %s %j never throws', (field, operator, value) => {
    const entry = { field, operator, value } as Entry;
    expect(() => shown(and(entry))).not.toThrow();
    if (operator === 'in') expect(shown(and(entry))).toEqual([]);
    if (operator === 'in' || typeof value !== 'string') expect(backupJobFilterSupports('no')(and(entry)).ok).toBe(false);
  });
});

describe('what the list accepts', () => {
  const supports = backupJobFilterSupports('not here');
  it.each(JOB_STATUSES)('the status %s', (value) => {
    expect(supports(and(status(value)))).toEqual({ ok: true });
  });
  it.each([
    ['a status nobody knows', status('exploded')],
    ['a list with one of them', statusIn('failed', 'exploded')],
    ['an empty list', statusIn()],
    ['a configuration without a name', config(' ')],
    ['a device without an id', device(' ')],
    ['several devices at once', { field: 'device', operator: 'in', value: ['d-a'] } as Entry],
    ['an operator the list does not have', { field: 'config', operator: 'contains', value: 'N' } as Entry],
    ['a field of another list', { field: 'hostname', operator: 'equals', value: 'a' } as Entry],
  ])('refuses %s, with its place', (_name, entry) => {
    expect(supports(and(status('failed'), or(config('Nightly'), entry)))).toEqual({
      ok: false, unsupported: [{ path: [1, 1], reason: 'not here' }],
    });
  });
});

describe('links from before the filter bar', () => {
  const read = (hash: string) => parseListHash(hash, BACKUP_JOBS_HASH);

  it.each(JOB_STATUSES)('class=%s is the status, and no class of the list any more', (value) => {
    expect(read(`#class=${value}`)).toMatchObject({ filter: and(status(value)), cls: null });
  });
  it.each([
    ['config=Nightly', 'Nightly'],
    ['config=Weekly%2C%20full', 'Weekly, full'],
    ['config=Weekly,%20full', 'Weekly, full'],
    ['config=--', '--'],
  ])('%s is the configuration with that name', (key, name) => {
    expect(read(`#overview&${key}`).filter).toEqual(and(config(name)));
  });
  it('both together narrow by both, beside the tab, the job, the search and the sort', () => {
    const next = translateLegacyFilterKeys('#overview&job=j1&class=failed&config=Nightly&q=al&sort=started.desc', BACKUP_JOBS_HASH);
    expect(next).toMatch(/^#overview&job=j1&q=al&sort=started\.desc&filters=/);
    expect(next).not.toMatch(/class|config/);
    expect(read(next).filter).toEqual(and(status('failed'), config('Nightly')));
  });
  it.each(['class=exploded', 'class=failed,running', 'class=exploded&config=Nightly', 'config=%20'])('%s holds the list', (keys) => {
    const { filter, unreadableFilter } = read(`#${keys}`);
    expect(filter).toBeNull();
    expect(unreadableFilter).toContain('old:');
  });
  it.each(['class', 'class=', 'config='])('%s never narrowed the list', (key) => {
    expect(read(`#${key}`)).toMatchObject({ filter: null });
    expect(read(`#${key}`).unreadableFilter).toBeUndefined();
  });
  it('a filter of the bar in the same link wins', () => {
    expect(read(`#class=running&${link(and(status('failed')))}`).filter).toEqual(and(status('failed')));
  });
});

describe('a link to a job', () => {
  it.each([['#job=a', 'a'], ['#overview&job=a', 'a'], ['#overview&class=failed', null], ['#profiles', null], ['', null]])('%s', (hash, job) => {
    expect(jobOfHash(hash)).toBe(job);
  });

  const before = `#overview&job=a&${link(and(config('Weekly, full')))}&q=al%2Cpha&sort=started.desc&page=2&size=25`;
  it('keeps the filter, search and order of the list it is opened over', () => {
    const next = keepListOnJobLink('#overview&job=b', before);
    expect(jobOfHash(next)).toBe('b');
    expect(parseListHash(next)).toEqual(parseListHash(before));
  });
  it('keeps one in the old form too', () => {
    expect(parseListHash(keepListOnJobLink('#job=b', '#class=failed'), BACKUP_JOBS_HASH).filter).toEqual(and(status('failed')));
  });
  it.each(['#overview&job=b&class=failed', '#overview&job=b&q=x', '#overview', '#profiles', ''])('leaves %s as it is', (hash) => {
    expect(keepListOnJobLink(hash, before)).toBe(hash);
  });
  it('has nothing to keep from another tab', () => {
    expect(keepListOnJobLink('#overview&job=b', '#mssql')).toBe('#overview&job=b');
  });
});

describe('what stays when the organization changes', () => {
  const kept = (hash: string) => {
    const next = jobListAcrossOrgSwitch(hash);
    return next === null ? null : parseListHash(next).filter;
  };
  it('the status stays; the configuration, the search, the job and the place go', () => {
    const next = jobListAcrossOrgSwitch(`#overview&job=a&q=alpha&page=2&${link(and(status('failed'), config('Nightly')))}`)!;
    expect(next).toMatch(/^filters=[\w-]+$/);
    expect(parseListHash(next).filter).toEqual(and(status('failed')));
  });
  it('keeps an old link by the same rule', () => {
    expect(kept('#class=failed&config=Nightly')).toEqual(and(status('failed')));
  });
  it('drops an "any of" that names a configuration whole, and keeps one of statuses in its simple form', () => {
    expect(kept(`#${link(or(status('failed'), config('Nightly')))}`)).toBeNull();
    expect(kept(`#${link(or(status('failed'), status('partial')))}`)).toEqual(or(status('failed'), status('partial')));
    expect(kept(`#${link(and(or(status('failed'), status('partial')), config('Nightly')))}`)).toEqual(or(status('failed'), status('partial')));
  });
  it.each(['', '#overview', '#overview&job=a', '#config=Nightly', '#restore?snapshot=s1', '#profiles'])('keeps nothing of "%s"', (hash) => {
    expect(jobListAcrossOrgSwitch(hash)).toBeNull();
  });
  it('a device goes, as the configuration does', () => {
    expect(kept(`#${link(and(status('failed'), device('d-b')))}`)).toEqual(and(status('failed')));
    expect(kept(`#${link(and(device('d-b')))}`)).toBeNull();
    expect(kept(`#${link(or(status('failed'), device('d-b')))}`)).toBeNull();
  });
  it('a filter that cannot be read goes on holding the list', () => {
    expect(parseListHash(jobListAcrossOrgSwitch('#filters=%21%21')!).unreadableFilter).toBe('!!');
  });
});
