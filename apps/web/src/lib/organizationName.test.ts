import { describe, expect, it } from 'vitest';
import './i18n';
import { organizationName } from './organizationName';

const ORGS = [{ id: 'o-1', name: 'Example Dental' }, { id: 'o-2', name: '' }];

describe('organizationName', () => {
  it('is the name as soon as it is known', () => {
    expect(organizationName(ORGS, 'o-1', false)).toBe('Example Dental');
  });
  it('claims no failure while the list is on its way', () => {
    expect(organizationName([], '3f2a9c10-0000-4000-8000-000000000000', false)).toBe('…');
  });
  it.each([['not in the list', '3f2a9c10-0000-4000-8000-000000000000'], ['without a name', 'o-2']])('says that it could not be loaded, never the id (%s)', (_name, id) => {
    expect(organizationName(ORGS, id, true)).toBe('Name could not be loaded');
  });
});
