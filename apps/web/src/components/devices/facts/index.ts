/** The web's half of the device facts (#15690): one entry per family of `DEVICE_FACTS` in `@breeze/shared`. */
import type { TFunction } from 'i18next';
import type { DeviceFactFamily } from '@breeze/shared';
import { BASELINE_FACT_COLUMNS } from './baseline';
import { CIS_FACT_COLUMNS } from './cis';
import { ONEDRIVE_FACT_COLUMNS } from './onedrive';
import { SECURITY_FACT_COLUMNS } from './security';
import { TIME_FACT_COLUMNS } from './time';
import type { DeviceFactColumns } from './types';

export type { DeviceFactColumns } from './types';

export const DEVICE_FACT_COLUMNS: Record<DeviceFactFamily, DeviceFactColumns> = {
  security: SECURITY_FACT_COLUMNS,
  onedrive: ONEDRIVE_FACT_COLUMNS,
  time: TIME_FACT_COLUMNS,
  baseline: BASELINE_FACT_COLUMNS,
  cis: CIS_FACT_COLUMNS,
};

/** The family's name: its heading in the column chooser and among the filter fields. */
export function factFamilyLabel(family: DeviceFactFamily, t: TFunction): string {
  switch (family) {
    case 'security':
      return t('factsSecurity:family');
    case 'onedrive':
      return t('factsOnedrive:family');
    default:
      // A family gets its words with its first fact.
      return family;
  }
}
