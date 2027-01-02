/**
 * A window that holds typed text asks before it closes: its `onClose` comes from
 * `useDiscardGuard`, or the form in it is known to the page (`useUnsavedForm`,
 * `useUnsavedGuard`). This reads the source of every component that draws a
 * `Dialog` or a `Drawer` and has a text field of its own, and of every one that
 * draws a question (`ConfirmDialog`) with a text field in it. One that uses none
 * of the three stands below with the reason, and leaves the list once it does.
 *
 * It sees files, not windows. Not seen: a second window in a file that uses a
 * hook already, and a field that a component of another file draws.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listSourceFiles, stripComments, WEB_SRC } from '@/lib/__tests__/uiCoherenceGuard';

const IN_WORK = 'in work';
const SEARCH = 'the only text field is a search field';

/** Paths under `components/`. */
const NO_HOOK: Record<string, string> = {
  // In work, in a change of their own.
  'devices/AddDeviceModal.tsx': IN_WORK,
  'devices/DeviceCompare.tsx': IN_WORK,
  'devices/DeviceVulnerabilitiesTab.tsx': IN_WORK,
  'devices/LinkGroupAddMemberDialog.tsx': IN_WORK,
  'devices/ManualAssetModal.tsx': IN_WORK,
  'devices/MoveDeviceOrgDialog.tsx': IN_WORK,
  'devices/ScriptPickerModal.tsx': IN_WORK,
  'pam/PamRespondModal.tsx': IN_WORK,
  'pam/PamRevokeModal.tsx': IN_WORK,
  'pam/PamRuleModal.tsx': IN_WORK,
  'pam/PamSignerGroupsTab.tsx': IN_WORK,
  'patches/HoldVersionDialog.tsx': IN_WORK,
  'patches/PatchApprovalModal.tsx': IN_WORK,
  'remote/EventViewer.tsx': IN_WORK,
  'remote/NewFolderDialog.tsx': IN_WORK,
  'vulnerabilities/VulnBulkActionModal.tsx': IN_WORK,

  // Nothing that a person would have to write again.
  'configurationPolicies/featureTabs/RemediationScriptPicker.tsx': SEARCH,
  'layout/CommandPalette.tsx': SEARCH,
  'scripts/ScriptsPage.tsx': SEARCH,
  'software/titles/AddToPolicyDialog.tsx': SEARCH,
  'tickets/MergeTicketDialog.tsx': SEARCH,
  'tickets/TicketLinksCard.tsx': SEARCH,
  'wisp/WispEntityPicker.tsx': SEARCH,
  'ai/WispGrantStepUpModal.tsx': 'a code of six digits',
  'settings/MoveUserToOrgDialog.tsx': 'a code of six digits',
  'settings/ProfilePage.tsx': 'a code or a password, and a short name for a passkey; the page holds its own form',
  'settings/MFASettings.tsx': 'the window shows recovery codes once and keeps its own rule; the fields stand on the page',
  'settings/MergeOrgModal.tsx': 'the name of the organization, typed to confirm',
  'devices/AssignParkedDeviceDialog.tsx': 'choices, a name typed to confirm and a code of six digits',
  'devices/BulkPurgeDialog.tsx': 'the number of devices, typed to confirm',
  'devices/networkDevice/settings/DangerSection.tsx': 'the name of the device, typed to confirm',
  'devices/ForceRebootDialog.tsx': 'the name of the computer, typed to confirm, and a code of six digits',
  'dr/DRExecuteDialog.tsx': 'the name of the plan, typed to confirm',
  'sensitiveData/RemediationModal.tsx': 'an approval token, pasted in',
  'settings/ArchiveOrgModal.tsx': 'one number of days',

  // Asked elsewhere.
  'alerts/delivery/EscalationPolicyDrawer.tsx': 'EscalationPoliciesSection holds the form, asks and holds the page',
  'alerts/delivery/RoutingRuleDrawer.tsx': 'RoutingSection holds the form, asks and holds the page',
  'configurationPolicies/featureTabs/PatchTab.tsx': 'the ring editor asks itself; the text fields stand on the page',

  // Not repaired yet: each loses what was typed on at least one way out.
  'billing/InvoiceDetail.tsx': 'to do: the reason for voiding an invoice',
  'billing/InvoicesPage.tsx': 'to do: the reason for voiding several invoices',
  'billing/quotes/QuoteActions.tsx': 'to do: the e-mail of a quote and the title of a copy',
};

const WINDOW = /<(?:Dialog|Drawer)[\s>]/;
const HOOK = /\b(?:useDiscardGuard|useUnsavedForm|useUnsavedGuard)\s*(?:<[^()]*>)?\(/;
const TEXT_TYPES = new Set(['text', 'email', 'url', 'password', 'tel', 'search']);

/** A `type` that is worked out at run time may be text. */
function hasTextField(source: string): boolean {
  if (/<textarea[\s>]/.test(source)) return true;
  return [...source.matchAll(/<input\b[\s\S]*?\/>/g)].some(([input]) => {
    const type = /\btype=["']([\w-]+)["']/.exec(input)?.[1];
    return type === undefined || TEXT_TYPES.has(type);
  });
}

/** What stands between the tags of each `ConfirmDialog`, its props included. */
const questions = (source: string): string[] => source.split('</ConfirmDialog>').slice(0, -1)
  .map((before) => before.slice(before.lastIndexOf('<ConfirmDialog')));

const windows = listSourceFiles(['.tsx'])
  .filter((file) => file.startsWith('components/'))
  .map((file) => ({ file: file.slice('components/'.length), source: stripComments(readFileSync(join(WEB_SRC, file), 'utf8')) }))
  .filter(({ source }) => (WINDOW.test(source) && hasTextField(source)) || questions(source).some(hasTextField));
const withoutHook = windows.filter(({ source }) => !HOOK.test(source)).map(({ file }) => file);

describe('windows with a text field ask before they close', () => {
  it('reads the windows at all', () => {
    const files = windows.map(({ file }) => file);
    expect(files).toEqual(expect.arrayContaining(['software/EditPackageDialog.tsx', 'callerVerification/VerifyCallerModal.tsx']));
    // Files with no window of their own, only such a question.
    expect(files).toEqual(expect.arrayContaining(['admin/ReasonDialog.tsx', 'devices/EdrActionButtons.tsx']));
  });

  it('takes a field for that of a question only when it stands in the question', () => {
    const inIt = '<input /><ConfirmDialog open /><ConfirmDialog open><textarea /></ConfirmDialog>';
    const besideIt = '<input /><ConfirmDialog open><p /></ConfirmDialog><textarea />';
    expect(questions(inIt).some(hasTextField)).toBe(true);
    expect(questions(besideIt).some(hasTextField)).toBe(false);
  });

  it('uses useDiscardGuard, useUnsavedForm or useUnsavedGuard, or stands in the list with a reason', () => {
    expect(
      withoutHook.filter((file) => !(file in NO_HOOK)),
      'Take `onClose` from useDiscardGuard (components/settings/useDiscardGuard.tsx), or add the file to NO_HOOK with the reason.',
    ).toEqual([]);
  });

  it('lists only windows that still use none of them', () => {
    expect(Object.keys(NO_HOOK).filter((file) => !withoutHook.includes(file)), 'Remove these from NO_HOOK.').toEqual([]);
  });
});
