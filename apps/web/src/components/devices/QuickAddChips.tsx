// The one-click filters every device list offers unless its page has its own (spec 4.4).
import type { FilterCondition } from '@breeze/shared';

export interface QuickAddChip {
  id: string;
  label: string;
  translationKey: `quickAddChips.chips.${string}`;
  condition: FilterCondition;
}

export const QUICK_ADD_CHIPS: QuickAddChip[] = [
  { id: 'online', label: 'Online', translationKey: 'quickAddChips.chips.online', condition: { field: 'status', operator: 'equals', value: 'online' } },
  { id: 'offline', label: 'Offline', translationKey: 'quickAddChips.chips.offline', condition: { field: 'status', operator: 'equals', value: 'offline' } },
  { id: 'servers', label: 'Servers', translationKey: 'quickAddChips.chips.servers', condition: { field: 'deviceRole', operator: 'equals', value: 'server' } },
  { id: 'needsPatches', label: 'Needs patches', translationKey: 'quickAddChips.chips.needsPatches', condition: { field: 'patches.pending', operator: 'equals', value: 'yes' } },
  { id: 'critical', label: 'Critical', translationKey: 'quickAddChips.chips.critical', condition: { field: 'alerts.critical', operator: 'equals', value: 'yes' } },
  { id: 'rebootNeeded', label: 'Reboot needed', translationKey: 'quickAddChips.chips.rebootNeeded', condition: { field: 'system.rebootRequired', operator: 'equals', value: 'yes' } },
  // #8611: online devices whose log shipping has been failing for >= 30 min.
  { id: 'logShippingFailing', label: 'Log shipping failing', translationKey: 'quickAddChips.chips.logShippingFailing', condition: { field: 'logShippingFailing', operator: 'equals', value: 'yes' } },
  { id: 'notSeen7d', label: 'Not seen 7d', translationKey: 'quickAddChips.chips.notSeen7d', condition: { field: 'daysSinceLastSeen', operator: 'greaterThan', value: 7 } },
  { id: 'lowDisk', label: 'Low disk', translationKey: 'quickAddChips.chips.lowDisk', condition: { field: 'metrics.diskPercent', operator: 'greaterThan', value: 90 } },
  { id: 'untagged', label: 'Untagged', translationKey: 'quickAddChips.chips.untagged', condition: { field: 'tags', operator: 'isEmpty', value: '' } }
];
