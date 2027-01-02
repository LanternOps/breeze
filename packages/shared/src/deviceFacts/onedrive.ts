import { FACT_IS, FACT_KNOWN, FACT_NUMBER } from './operators';
import type { DeviceFactFamilyDefinition, DeviceFactField } from './types';

/** Sort keys of the family, joined into `DEVICE_LIST_PROJECTION_SORT_KEYS`. */
export const ONEDRIVE_FACT_SORT_KEYS = [
  'onedrive.signedIn',
  'onedrive.filesOnDemandOn',
  'onedrive.kfmRedirected',
  'onedrive.kfmShare',
  'onedrive.mountedCount',
  'onedrive.entitledCount',
  'onedrive.driftCount',
  'onedrive.lastReportedAt',
] as const;

/** A count: unknown when the report held a list the server does not store. */
const COUNT = { type: 'number', operators: [...FACT_NUMBER, ...FACT_KNOWN], newOperators: FACT_KNOWN } as const satisfies Partial<DeviceFactField>;

/** The OneDrive state a device reports. */
export const ONEDRIVE_FACTS: DeviceFactFamilyDefinition = {
  family: 'onedrive',
  projection: 'onedrive',
  sortKeys: ONEDRIVE_FACT_SORT_KEYS,
  groupUse: true,
  fields: [
    { key: 'onedrive.reported', label: 'OneDrive report', type: 'boolean', operators: FACT_IS, alwaysKnown: true },
    { key: 'onedrive.signedIn', label: 'OneDrive sign-in', type: 'boolean', operators: FACT_IS, sortKey: 'onedrive.signedIn' },
    { key: 'onedrive.filesOnDemandOn', label: 'Files On-Demand', type: 'boolean', operators: FACT_IS, sortKey: 'onedrive.filesOnDemandOn' },
    {
      key: 'onedrive.kfmProtected', label: 'All folders protected', type: 'boolean',
      operators: [...FACT_IS, ...FACT_KNOWN], newOperators: FACT_KNOWN,
    },
    { ...COUNT, key: 'onedrive.kfmFolders', label: 'Folders found' },
    { ...COUNT, key: 'onedrive.kfmRedirected', label: 'Folders redirected', sortKey: 'onedrive.kfmRedirected' },
    { ...COUNT, key: 'onedrive.mountedCount', label: 'Mounted libraries', sortKey: 'onedrive.mountedCount' },
    { ...COUNT, key: 'onedrive.entitledCount', label: 'Entitled libraries', sortKey: 'onedrive.entitledCount' },
    { ...COUNT, key: 'onedrive.driftCount', label: 'Library drift', sortKey: 'onedrive.driftCount' },
    {
      key: 'onedrive.lastReportedAt', label: 'OneDrive last report', type: 'datetime',
      // `isNull` keeps its meaning "no state reported": a stored state always has a time.
      operators: ['withinLast', 'notWithinLast', 'before', 'after', ...FACT_KNOWN],
      groupOperators: ['withinLast', 'notWithinLast'],
      sortKey: 'onedrive.lastReportedAt',
    },
  ],
};
