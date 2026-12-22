import { describe, expect, it } from 'vitest';
import { drExecutionView, recordedDrExecutionGroups } from './drExecutionView';
describe('execution status view', () => {
  it('retains display results and leaves stored input intact', () => {
    const stored = { results: { definition: { groups: [{ devices: ['device-1'] }] }, plannedGroups: [], dispatchStatus: 'queued' } };
    expect(drExecutionView(stored).results).toEqual({ plannedGroups: [], dispatchStatus: 'queued' });
    expect(stored.results.definition.groups[0]?.devices).toEqual(['device-1']);
  });
});

describe('the groups recorded for an execution', () => {
  const definition = {
    version: 1,
    groups: [
      { id: 'g-2', name: 'Tier 2', sequence: 1, dependsOnGroupId: 'g-1', devices: ['d-2'], estimatedDurationMinutes: 45, restoreConfig: { commandType: 'x' } },
      { id: 'g-1', name: 'Tier 1', sequence: 0, dependsOnGroupId: null, devices: ['d-1', 7], estimatedDurationMinutes: null },
    ],
  };

  it('come from the definition the execution was started with, in order, without the restore configuration', () => {
    expect(recordedDrExecutionGroups({ definition, groupResults: [{ groupId: 'other', name: 'Other', devices: [] }] })).toEqual([
      { id: 'g-1', name: 'Tier 1', sequence: 0, dependsOnGroupId: null, devices: ['d-1'], estimatedDurationMinutes: null },
      { id: 'g-2', name: 'Tier 2', sequence: 1, dependsOnGroupId: 'g-1', devices: ['d-2'], estimatedDurationMinutes: 45 },
    ]);
  });

  it('come from the stored results when no definition was kept', () => {
    expect(recordedDrExecutionGroups({
      plannedGroups: [{ id: 'g-1', estimatedDurationMinutes: 20 }],
      groupResults: [{ groupId: 'g-1', name: 'Tier 1', sequence: 0, status: 'completed', devices: [{ id: 'd-1' }, { deviceId: 'd-2' }] }],
    })).toEqual([
      { id: 'g-1', name: 'Tier 1', sequence: 0, dependsOnGroupId: null, devices: ['d-1', 'd-2'], estimatedDurationMinutes: 20 },
    ]);
  });

  it('are an empty list for an execution started without groups', () => {
    expect(recordedDrExecutionGroups({ definition: { version: 1, groups: [] } })).toEqual([]);
  });

  it.each([
    ['null', null],
    ['an empty document', {}],
    ['a list', []],
    ['empty results', { groupResults: [] }],
    ['results without names', { groupResults: [{ groupId: 'g-1', devices: [] }] }],
    ['a definition that is not readable', { definition: { groups: [{ id: 'g-1' }] } }],
  ])('are unknown for %s', (_name, results) => {
    expect(recordedDrExecutionGroups(results)).toBeNull();
  });
});
