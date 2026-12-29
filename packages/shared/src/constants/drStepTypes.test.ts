import { describe, expect, it } from 'vitest';
import {
  DR_REHEARSAL_STEP_TYPES,
  DR_STEP_TYPES,
  drGroupsWithoutRehearsal,
  hasDrRehearsalForm,
  isDrStepType,
  normalizeDrStepType,
  type DrStepType,
} from './drStepTypes';

describe('normalizeDrStepType', () => {
  it.each(DR_STEP_TYPES)('maps every case spelling of %s to the canonical value', (type) => {
    for (const spelling of [type, type.toUpperCase(), type.toLowerCase(), ` ${type} `]) {
      expect(normalizeDrStepType(spelling)).toBe(type);
    }
  });

  it('rejects unknown and non-string values', () => {
    for (const value of ['', 'vm_restore', 'file_delete', null, undefined, 4, {}]) {
      expect(normalizeDrStepType(value)).toBeNull();
    }
  });

  it('isDrStepType only accepts the canonical spelling', () => {
    expect(isDrStepType('vm_restore_from_backup')).toBe(true);
    expect(isDrStepType('VM_RESTORE_FROM_BACKUP')).toBe(false);
  });
});

describe('hasDrRehearsalForm', () => {
  // Every step type is decided here by hand. A new one fails this suite until
  // someone states whether a rehearsal can run it; until then it cannot.
  const REHEARSES: Record<DrStepType, boolean> = {
    vm_restore_from_backup: false,
    vm_instant_boot: false,
    hyperv_restore: false,
    mssql_restore: false,
    bmr_recover: false,
    BARE_METAL_REBUILD: true,
  };

  it('decides every step type', () => {
    expect(Object.keys(REHEARSES).sort()).toEqual([...DR_STEP_TYPES].sort());
    expect([...DR_REHEARSAL_STEP_TYPES]).toEqual(DR_STEP_TYPES.filter((type) => REHEARSES[type]));
  });

  it.each(DR_STEP_TYPES)('answers %s in every stored spelling', (type) => {
    for (const spelling of [type, type.toUpperCase(), type.toLowerCase(), ` ${type} `]) {
      expect(hasDrRehearsalForm(spelling)).toBe(REHEARSES[type]);
    }
  });

  it('has no rehearsal form for a missing or unknown step type', () => {
    for (const value of ['', 'file_delete', null, undefined, 4, {}]) expect(hasDrRehearsalForm(value)).toBe(false);
  });

  it('lists the groups that keep a plan from being rehearsed, in order', () => {
    const group = (name: string, restoreConfig: unknown) => ({ name, restoreConfig });
    const groups = [
      group('rebuild', { commandType: 'bare_metal_rebuild' }),
      group('sql', { commandType: 'mssql_restore' }),
      group('unset', {}),
      group('none', null),
    ];
    expect(drGroupsWithoutRehearsal(groups).map(({ name }) => name)).toEqual(['sql', 'unset', 'none']);
  });
});
