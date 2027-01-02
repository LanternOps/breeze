import { describe, expect, it } from 'vitest';
import { LIST_PAGE_SIZES } from './listPreferences';
import { findingListQuerySchema, findingScopeQuerySchema } from './securityFindings';

const id = '5b0c6b1e-6f0f-4c39-9f0e-0c1f3a2b4d5e';
const refused = (query: Record<string, unknown>) => {
  const result = findingListQuerySchema.safeParse(query);
  return result.success ? null : result.error.issues[0]?.path[0];
};

describe('findingListQuerySchema', () => {
  it('the request fills in the defaults', () => {
    expect(findingListQuerySchema.parse({})).toEqual({
      state: ['open', 'in_progress'],
      disconnected: false,
      sort: 'severity',
      dir: 'desc',
      page: 1,
      limit: 50,
    });
  });

  it('the default states are a new list for each request', () => {
    findingListQuerySchema.parse({}).state!.push('closed');
    expect(findingListQuerySchema.parse({}).state).toEqual(['open', 'in_progress']);
  });

  it('a status alone does not add states', () => {
    const query = findingListQuerySchema.parse({ status: 'removed,allowed' });
    expect(query.status).toEqual(['removed', 'allowed']);
    expect(query.state).toBeUndefined();
  });

  it('state and status together are both kept', () => {
    expect(findingListQuerySchema.parse({ state: 'closed', status: 'removed' })).toMatchObject({
      state: ['closed'],
      status: ['removed'],
    });
  });

  it('reads every parameter', () => {
    const query = {
      state: 'open,contained', severity: 'critical,unknown', source: 'breeze,sentinelone,huntress,bitdefender',
      orgId: id, siteId: id, deviceId: id, partnerId: id, category: 'malware', search: ' tool.exe ',
      from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00+02:00',
      hasIncident: 'false', disconnected: 'true', sort: 'detectedAt', dir: 'asc', page: '3', limit: '200',
    };
    expect(findingListQuerySchema.parse(query)).toEqual({
      ...query,
      state: ['open', 'contained'],
      severity: ['critical', 'unknown'],
      source: ['breeze', 'sentinelone', 'huntress', 'bitdefender'],
      search: 'tool.exe',
      hasIncident: false,
      disconnected: true,
      page: 3,
      limit: 200,
    });
  });

  it('a word named twice counts once, with or without spaces', () => {
    expect(findingListQuerySchema.parse({ state: 'open, open' }).state).toEqual(['open']);
  });

  it('takes each size of the shared list', () => {
    for (const limit of LIST_PAGE_SIZES) expect(findingListQuerySchema.parse({ limit: String(limit) }).limit).toBe(limit);
  });

  it.each([
    ['limit', '30'], ['limit', '0'], ['limit', '500'], ['limit', ''], ['limit', 'all'],
    ['page', '0'], ['page', '-1'], ['page', '1.5'], ['page', 'x'],
  ])('limit 30 and page 0 are refused: %s=%j', (name, value) => {
    expect(refused({ [name]: value })).toBe(name);
  });

  it('a one-letter search is refused, also with spaces around it', () => {
    for (const search of ['a', ' a ', '', 'a'.repeat(201), 'a\0b']) expect(refused({ search }), JSON.stringify(search)).toBe('search');
    for (const search of ['ab', 'a'.repeat(200)]) expect(refused({ search }), search).toBeNull();
  });

  it.each([
    ['state', 'open,active'], ['state', 'Open'], ['severity', 'critical,urgent'],
    ['state', ''], ['state', 'open,'], ['severity', ','], ['source', ''], ['status', ''], ['status', 'removed,'],
    ['source', 'Sentinel One'], ['source', "x' OR 1=1"], ['status', 'x'.repeat(31)], ['status', 'a\0'],
  ])('lists refuse a word that is not in them: %s=%j', (name, value) => {
    expect(refused({ [name]: value })).toBe(name);
  });

  it('a parameter sent twice is refused', () => {
    expect(refused({ state: ['open', 'closed'] })).toBe('state');
  });

  it.each([
    ['from', '2026-12-01'], ['from', '2026-12-01T00:00:00'], ['to', 'yesterday'],
    // Years that Postgres, or the ISO text of a Date, cannot hold in UTC.
    ['from', '0000-01-01T00:00:00Z'], ['to', '9999-12-31T23:59:59-10:00'],
    ['hasIncident', '1'], ['disconnected', 'yes'], ['sort', 'title'], ['dir', 'down'],
    ['orgId', 'x'], ['siteId', 'x'], ['deviceId', 'x'], ['partnerId', 'x'], ['category', ''], ['category', 'a\0'],
  ])('a value nobody can read is refused: %s=%j', (name, value) => {
    expect(refused({ [name]: value })).toBe(name);
  });
});

describe('findingScopeQuerySchema', () => {
  it('takes the four ids and nothing else', () => {
    expect(findingScopeQuerySchema.parse({ orgId: id, siteId: id, deviceId: id, partnerId: id, state: 'open' })).toEqual({
      orgId: id, siteId: id, deviceId: id, partnerId: id,
    });
    expect(findingScopeQuerySchema.parse({})).toEqual({});
    expect(findingScopeQuerySchema.safeParse({ orgId: 'x' }).success).toBe(false);
  });
});
