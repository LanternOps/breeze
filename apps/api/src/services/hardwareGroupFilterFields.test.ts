import { describe, expect, it } from 'vitest';
import { FILTER_FIELDS } from './filterFieldCatalog';
import {
  HARDWARE_GROUP_FILTER_COLUMNS,
  changedHardwareFilterFields,
} from './hardwareGroupFilterFields';

describe('hardware group filter fields (#13916)', () => {
  it('lists every hardware.* filter field the hardware report writes (all but the health rollup)', () => {
    // hardware.health is read from device_hardware_health, which the hardware
    // health ingest writes and re-evaluates on its own. Every other hardware.*
    // field is a device_hardware column this report writes, so a new one added
    // to the catalog must be added to the list or its groups go stale.
    const catalog = FILTER_FIELDS
      .map((field) => field.key)
      .filter((key) => key.startsWith('hardware.') && key !== 'hardware.health')
      .sort();
    expect(HARDWARE_GROUP_FILTER_COLUMNS.map((column) => `hardware.${column}`).sort()).toEqual(catalog);
  });

  it('names only the filterable fields whose reported value differs from the stored one', () => {
    const stored = {
      manufacturer: 'Dell Inc.', model: 'OptiPlex 7060', serialNumber: 'ABC123', cpuModel: 'i7',
      cpuCores: 6, ramTotalMb: 16384, diskTotalGb: 512, gpuModel: 'UHD 630',
    };
    expect(changedHardwareFilterFields(stored, { ...stored, ramTotalMb: 32768, cpuModel: 'i9' }))
      .toEqual(['hardware.cpuModel', 'hardware.ramTotalMb']);
  });

  it('names nothing when every filterable value is unchanged', () => {
    const stored = { manufacturer: 'Dell Inc.', ramTotalMb: 16384 };
    expect(changedHardwareFilterFields(stored, { manufacturer: 'Dell Inc.', ramTotalMb: 16384 })).toEqual([]);
  });

  it('ignores fields the report leaves out (the upsert does not write them)', () => {
    expect(changedHardwareFilterFields({ ramTotalMb: 16384, gpuModel: 'X' }, { ramTotalMb: 16384 })).toEqual([]);
  });

  it('ignores reported values no group rule can read', () => {
    const reported = { ramTotalMb: 16384, biosVersion: '1.2.3', cpuThreads: 12, systemUuid: 'u', tpmAvailable: true };
    expect(changedHardwareFilterFields({ ramTotalMb: 16384 }, reported)).toEqual([]);
  });

  it('treats a device with no stored hardware row as every reported filterable field changing', () => {
    const firstReport = { manufacturer: 'Dell Inc.', ramTotalMb: 8192, biosVersion: '1' };
    expect(changedHardwareFilterFields(null, firstReport))
      .toEqual(['hardware.manufacturer', 'hardware.ramTotalMb']);
    expect(changedHardwareFilterFields(undefined, { cpuCores: 4 })).toEqual(['hardware.cpuCores']);
  });

  it('counts a stored NULL as different from any reported value', () => {
    expect(changedHardwareFilterFields({ serialNumber: null }, { serialNumber: '' })).toEqual(['hardware.serialNumber']);
  });
});
