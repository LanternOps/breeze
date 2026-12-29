import { PERMISSION_GRANTS } from '@breeze/shared';
import { describe, expect, it } from 'vitest';

type Labels = { permissionLabels: { resources: Record<string, string>; actions: Record<string, string> } };
const locales = import.meta.glob<Labels>('../../locales/*/settings.json', { eager: true, import: 'default' });

const grants = Object.values(PERMISSION_GRANTS).filter((grant) => grant.resource !== '*');
const named = (codes: string[]) => [...new Set(codes)].sort();

describe('the labels of the permissions', () => {
  it('are read from all 8 languages', () => {
    expect(Object.keys(locales)).toHaveLength(8);
  });

  it.each(Object.entries(locales))('%s names every resource and every action of the shared list', (_file, { permissionLabels }) => {
    const missing = (labels: Record<string, string>, codes: string[]) => named(codes).filter((code) => !labels[code]?.trim());
    expect(missing(permissionLabels.resources, grants.map((grant) => grant.resource)), 'permissionLabels.resources').toEqual([]);
    expect(missing(permissionLabels.actions, grants.map((grant) => grant.action)), 'permissionLabels.actions').toEqual([]);
  });
});
