import { expect, it } from 'vitest';
import { readFleetHash, fleetQuery, INITIAL_FLEET_STATE } from './fleetState';
it('round-trips view, filters and page without query-string UI state', () => {
  const state = readFleetHash(
    'view=domain&health=warning&finding=sync_stale&role=member&orgId=11111111-1111-4111-8111-111111111111&page=2',
  );
  expect(state).toMatchObject({
    view: 'domain',
    health: 'warning',
    finding: 'sync_stale',
    role: 'member',
    page: 2,
  });
  expect(fleetQuery(state, null).get('finding')).toBe('sync_stale');
  expect(fleetQuery(state, null).has('view')).toBe(false);
});
it('rejects invalid vocabularies, inherited keys, UUIDs and pages', () => {
  expect(
    readFleetHash(
      'view=toString&health=bad&finding=bad&role=bad&orgId=bad&siteId=bad&page=-2',
    ),
  ).toEqual(INITIAL_FLEET_STATE);
  expect(readFleetHash('page=1.5').page).toBe(1);
});
it('intersects page filtering with the global organization selection', () => {
  const state = readFleetHash('orgId=11111111-1111-4111-8111-111111111111');
  expect(
    fleetQuery(state, '22222222-2222-4222-8222-222222222222').get('orgId'),
  ).toBe('22222222-2222-4222-8222-222222222222');
});
it('keeps "no domain" apart from a named domain', () => {
  expect(fleetQuery(readFleetHash('noDomain=1'), null).get('noDomain')).toBe('true');
  expect(readFleetHash('noDomain=1&domain=example.com')).toMatchObject({ domain: 'example.com', noDomain: '' });
  expect(readFleetHash('noDomain=yes').noDomain).toBe('');
});
it('takes a search up to the length the API takes, and sends none that is blank', () => {
  expect(readFleetHash(`q=${'a'.repeat(255)}`).q).toHaveLength(255);
  expect(readFleetHash(`q=${'a'.repeat(256)}`).q).toBe('');
  expect(fleetQuery(readFleetHash('q=+desk+'), null).get('search')).toBe('desk');
  expect(fleetQuery(readFleetHash('q=++'), null).has('search')).toBe(false);
});
