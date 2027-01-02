import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classesOf as classesIn, HUES, ICON, isWrong, sourceFilesOf, wrongFilesOf } from '../../testUtils/fixedColours';
import { expectReadable, PANE_BASES, QUEUE_BASES } from '../../testUtils/themeContrast';

/** Files with such a colour today. Only ever take a line out: a clean file that is still listed fails too. */
const NOT_CLEAN_YET: string[] = [
  'AddDeviceModal.tsx',
  'AnomalyEpisodeCard.tsx',
  'AssignParkedDeviceDialog.tsx',
  'BulkPurgeDialog.tsx',
  'DeviceActivityFeed.tsx',
  'DeviceCard.tsx',
  'DeviceCompare.tsx',
  'DeviceEdrGenericSection.tsx',
  'DeviceEdrPanel.tsx',
  'DeviceFilesystemTab.tsx',
  'DeviceGroupMenu.tsx',
  'DeviceGroupMenuConfirm.tsx',
  'DeviceHardwareInventory.tsx',
  'DeviceMonitoringTab.tsx',
  'DevicePatchStatusTab.tsx',
  'DeviceReliabilityPanel.tsx',
  'DeviceSecurityTab.tsx',
  'DeviceSoftwareInventory.tsx',
  'DeviceVendorUpdatesSection.tsx',
  'DeviceWarrantyCard.tsx',
  'DeviceWorkloadsTab.tsx',
  'EdrActionHistory.tsx',
  'FleetPostureReport.tsx',
  'ReattachDeviceForm.tsx',
  'ScriptPickerModal.tsx',
  'UnassignedDevicesList.tsx',
  'UninstallStateBadge.tsx',
  'hardware/ComponentStatePill.tsx',
  'hardware/SourcesFooter.tsx',
  'list/deviceColumnCells.tsx',
  'networkDevice/CopyButton.tsx',
  'networkDevice/NetworkChecksSection.tsx',
  'networkDevice/NetworkDeviceStats.tsx',
  'networkDevice/OidTable.tsx',
  'networkDevice/OpenPortsSection.tsx',
  'networkDevice/ReachabilityCard.tsx',
  'networkDevice/ThresholdAlertsSection.tsx',
  'networkDevice/health/GenericHealth.tsx',
  'networkDevice/health/PrinterHealth.tsx',
  'networkDevice/settings/SnmpConfigForm.tsx',
  'time/DeviceTimeSection.tsx',
  'time/DomainGroupView.tsx',
  'time/TimeDeviceList.tsx',
  'time/TimeSyncEnforcement.tsx',
];

const classesOf = (file: string): string[] => classesIn(join(import.meta.dirname, file));

describe('colours of the device pages', () => {
  it.each([
    ['text-blue-700', true],
    ['bg-red-50 text-destructive-ink', true],
    ['bg-warning/15 text-warning', true],
    ['h-4 w-4 text-emerald-600', false],
    ['text-amber-700 dark:text-amber-400', false],
    ['bg-warning/15 text-warning-ink', false],
  ])('the rule: %s', (classes, wrong) => expect(isWrong(classes)).toBe(wrong));

  it('no other file has a light-only or pale colour, and the list has only files that do', () => {
    expect(sourceFilesOf(import.meta.dirname).length).toBeGreaterThan(150);
    expect(wrongFilesOf(import.meta.dirname)).toEqual([...NOT_CLEAN_YET].sort());
  });
});

/** Coloured text on a tint or a card, as these files write it, measured against the theme. */
const MEASURED = [
  '../backup/DeviceVaultStatus.tsx',
  'DeviceBootPerformanceTab.tsx',
  'DeviceChangeHistoryTab.tsx',
  'DeviceEventLogViewer.tsx',
  'DeviceInfoTab.tsx',
  'DeviceIpHistoryTab.tsx',
  'DeviceLogsTab.tsx',
  'DeviceManagementTab.tsx',
  'DeviceOneDriveTab.tsx',
  'DevicePerformanceGraphs.tsx',
  'DevicePeripheralsTab.tsx',
  'DevicePlaybookHistory.tsx',
  'DeviceQueuedActions.tsx',
  'PreAssignmentDenied.tsx',
  'ProcessDrilldownPanel.tsx',
  'RebootScheduledBadge.tsx',
  'ReinstalledBadge.tsx',
  'filesystem/CleanupPanel.tsx',
  'filesystem/SnapshotPanels.tsx',
  'list/deviceRowBadges.tsx',
];
const STATUS_TEXT = new RegExp(`(?:^|\\s)text-(?:(?:warning|success|info)(?:-ink)?|destructive-ink|primary-ink|(?:${HUES})-\\d{2,3})(?:\\s|$)`);
/** Grey text on a grey fill of its own, not one that comes with the pointer. */
const isNeutralChip = (classes: string): boolean =>
  /(?:^|\s)text-muted-foreground(?:\s|$)/.test(classes) && /(?:^|\s)bg-muted(?:\/\d+)?(?:\s|$)/.test(classes);
const coloured = MEASURED.flatMap((file) =>
  [...new Set(classesOf(file))]
    .filter((classes) => (STATUS_TEXT.test(classes) || isNeutralChip(classes)) && !ICON.test(classes))
    .map((classes): [string, string] => [file, classes]));

describe('status text of the cleaned files clears 4.5:1 in both themes', () => {
  it.each(coloured)('%s: %s', (file, classes) =>
    expectReadable(file, classes, [], file.startsWith('list/') ? QUEUE_BASES : PANE_BASES));

  // A tint behind the text comes from the banner here, so the sweep above cannot see it.
  it('the texts of the held power action are readable on its banner', () => {
    const classes = classesOf('DeviceQueuedActions.tsx');
    const banner = classes.filter((c) => c.includes('bg-warning/10'));
    const texts = classes.slice(classes.indexOf(banner[0]!)).filter((c) => /(?:^|\s)text-xs(?:\s|$)/.test(c)).slice(0, 2);
    expect(banner).toHaveLength(1);
    expect(texts[1]).toContain('border');
    for (const text of texts) expectReadable('held power action', text, banner, PANE_BASES);
  });
});
