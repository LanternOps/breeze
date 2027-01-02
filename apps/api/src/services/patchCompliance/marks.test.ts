import { describe, expect, it } from 'vitest';
import { ringEditMovesDevices } from './marks';

describe('ringEditMovesDevices', () => {
  const ring = { name: 'Pilot', description: null, ringOrder: 1, enabled: true, deadlineDays: 14, categories: ['security'], autoApprove: { enabled: true, severities: ['critical'] } };

  it.each([
    ['nothing', {}],
    ['its labels', { name: 'First', description: 'Text', ringOrder: 2, updatedAt: new Date() }],
    ['its name, with the rest sent as it was', { ...ring, name: 'First', autoApprove: { severities: ['critical'], enabled: true } }],
  ])('no: %s', (_, changes) => expect(ringEditMovesDevices(ring, changes)).toBe(false));

  it.each([
    ['a deadline', { deadlineDays: 7 }],
    ['a deadline that is taken away', { deadlineDays: null }],
    ['a rule inside', { name: 'First', autoApprove: { enabled: true, severities: ['critical', 'important'] } }],
    ['enabled', { enabled: false }],
    ['a field it was not told about', { somethingNew: true }],
  ])('yes: %s', (_, changes) => expect(ringEditMovesDevices(ring, changes)).toBe(true));
});
