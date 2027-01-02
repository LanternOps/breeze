import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classesOf, HUES, ICON, isWrong, sourceFilesOf } from '../testUtils/fixedColours';
import { PANE_BASES, worstContrast } from '../testUtils/themeContrast';

/*
 * The colours of these folders follow the theme (DESIGN.md, "Ink Rule"). Add a
 * folder of `components` by one line. The device pages have the same rule in
 * `components/devices/deviceColours.test.ts`.
 */
const FOLDERS = [
  'account',
  'ai',
  'ai-risk',
  'aiAgents',
  'approvals',
  'auth',
  'common',
  'discovery',
  'filters',
  'fleet',
  'fleetDesign',
  'layout',
  'oauth',
  'organizations',
  'remote',
  'setup',
  'shared',
  'sites',
  'snmp',
  'toolSources',
  'topology',
  'wisp',
  'workspace',
];

const BLACK = 'right as it is: the area around a remote screen is black in both themes';
const SOURCE_ON_BLACK = 'the script source is on a black area; the link still has to change';
const TO_DO = 'not repaired yet';
const PRIMARY_ON_TINT = 'not repaired yet: text-primary on its own tint is under 4.5:1 in the dark theme';

/** The files that still have a fixed colour, and why. A clean file that is still listed fails too. */
const LEFT: Record<string, string> = {
  'ai/AiConversationList.tsx': PRIMARY_ON_TINT,
  'ai/ScriptProposalApprovalCard.tsx': SOURCE_ON_BLACK,
  'ai-risk/tierConfig.ts': TO_DO,
  'aiAgents/FixMemoryPage.tsx': TO_DO,
  'auth/ForcedMfaSetupPage.tsx': TO_DO,
  'auth/PasswordStrength.tsx': TO_DO,
  'auth/StatusIcon.tsx': TO_DO,
  'discovery/pingFormat.ts': TO_DO,
  'filters/DeviceTargetSelector.tsx': PRIMARY_ON_TINT,
  'filters/ValueInput.tsx': PRIMARY_ON_TINT,
  'fleetDesign/FleetDesignViewer.tsx': TO_DO,
  'layout/Header.tsx': TO_DO,
  'layout/OrgSwitcher.tsx': PRIMARY_ON_TINT,
  'layout/RailSectionFlyout.tsx': PRIMARY_ON_TINT,
  'organizations/board/boardColumns.tsx': PRIMARY_ON_TINT,
  'organizations/board/ReadinessChips.tsx': TO_DO,
  'organizations/record/OrgKeyDatesCard.tsx': PRIMARY_ON_TINT,
  'remote/EventViewer.tsx': TO_DO,
  'remote/FileManager.tsx': TO_DO,
  'remote/FolderPickerDialog.tsx': TO_DO,
  'remote/QuickSupportPage.tsx': TO_DO,
  'remote/RegistryEditor.tsx': TO_DO,
  'remote/RemoteTerminal.tsx': TO_DO,
  'remote/RemoteToolsPage.tsx': TO_DO,
  'remote/SessionHistory.tsx': TO_DO,
  'remote/SessionHistoryPage.tsx': TO_DO,
  'remote/VncViewer.tsx': BLACK,
  'remote/VncViewerPage.tsx': BLACK,
  'remote/desktop/BrowserDesktopPage.tsx': BLACK,
  'shared/ConfirmDialog.tsx': TO_DO,
  'shared/FactPopover.tsx': TO_DO,
  'shared/OverflowTabs.tsx': PRIMARY_ON_TINT,
  'shared/ScopeBadge.tsx': PRIMARY_ON_TINT,
};

const COMPONENTS = join(import.meta.dirname, '../components');

const STATUS_TEXT = new RegExp(`(?:^|\\s)text-(?:(?:warning|success|destructive|primary|info)(?:-ink)?|(?:${HUES})-\\d{2,3})(?:\\s|$)`);
const TINT = new RegExp(`(?:^|\\s)bg-(?:warning|success|destructive|primary|info|muted|${HUES})(?:-\\d{2,3})?/\\d+(?:\\s|$)`);

/** Coloured text on a tint of its own, under 4.5:1 in one of the themes. */
const isPale = (classes: string): boolean =>
  STATUS_TEXT.test(classes) && TINT.test(classes) && !ICON.test(classes) &&
  (['light', 'dark'] as const).some((theme) => worstContrast(theme, classes, [], PANE_BASES).ratio < 4.5);

describe('fixed colours', () => {
  it.each([
    ['text-blue-700', true],
    ['bg-red-50 text-destructive-ink', true],
    ['bg-warning/15 text-warning', true],
    ['h-4 w-4 text-emerald-600', false],
    ['text-amber-700 dark:text-amber-400', false],
    ['bg-warning/15 text-warning-ink', false],
  ])('the rule: %s', (classes, wrong) => expect(isWrong(classes)).toBe(wrong));

  it.each([
    ['bg-primary/10 text-primary', true],
    ['bg-destructive/15 text-destructive', true],
    ['bg-primary/10 text-primary-ink', false],
    ['bg-destructive/15 text-destructive-ink', false],
  ])('4.5:1 on its own tint in both themes: %s', (classes, pale) => expect(isPale(classes)).toBe(pale));

  it('the list names only files of these folders', () => {
    expect(Object.keys(LEFT).filter((file) => !FOLDERS.some((folder) => file.startsWith(`${folder}/`)))).toEqual([]);
  });

  it.each(FOLDERS)('%s: no other file has such a colour, and the list has only files that do', (folder) => {
    const root = join(COMPONENTS, folder);
    const files = sourceFilesOf(root);
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((file) => classesOf(join(root, file)).some((c) => isWrong(c) || isPale(c))).map((file) => `${folder}/${file}`))
      .toEqual(Object.keys(LEFT).filter((file) => file.startsWith(`${folder}/`)).sort());
  });
});
