/**
 * A window that holds typed text asks before it closes: its `onClose` comes from
 * `useDiscardGuard`, or the form in it is known to the page (`useUnsavedForm`,
 * `useUnsavedGuard`). This reads the source of every component that draws a
 * `Dialog` or a `Drawer` and has a text field of its own, and of every one that
 * draws a question (`ConfirmDialog`) with a text field in it, and of every one that
 * writes `role="dialog"` by hand and has a text field. One that uses none of the
 * three stands below with the reason, and leaves the list once it does. A window
 * that calls `useDiscardGuard` also has to use the `requestClose` of each call:
 * without it, the page is held and the window still closes without a question.
 *
 * It sees files, not windows. Not seen: a second window in a file that uses a
 * hook already, a field that a component of another file draws, and a
 * `requestClose` that stands on one way out and not on another.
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
  'devices/DeviceGroupMenu.tsx': SEARCH,
  'shared/filter/AddFilter.tsx': SEARCH,
  'shared/list/ColumnChooser.tsx': SEARCH,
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
  'devices/networkDevice/ProxyConnectPopover.tsx': 'a port, and an agent looked up by its name',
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
  'time/TimerWidget.tsx': 'to do: the description, on Cancel, Escape, a link and a switch of the organization',
  'billing/InvoiceDetail.tsx': 'to do: the reason for voiding an invoice',
  'billing/InvoicesPage.tsx': 'to do: the reason for voiding several invoices',
  'billing/quotes/QuoteActions.tsx': 'to do: the e-mail of a quote and the title of a copy',
};

/** They call `useDiscardGuard` to hold the page only. */
const HOLDS_PAGE_ONLY: Record<string, string> = {
  'discovery/AcknowledgeChangesDialog.tsx': 'the panel keeps the note for the next time',
  'remote/RegistryEditor.tsx': 'the window for a value asks with a question of its own',
  'incidents/IncidentTextDialogs.tsx': 'the text is still there when the dialog opens again',
};

const WINDOW = /<(?:Dialog|Drawer)[\s>]|<[a-z]+\b[^<]*?\brole=["']dialog["']/;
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

/** For each call of `useDiscardGuard`: is its `requestClose` used, under the name that it has there, or handed on? */
const guardsUsed = (source: string): boolean[] => {
  const CALL = /(?:\bconst\s+(\{[^}]*\}|\w+)\s*=\s*|(\.\.\.))?\buseDiscardGuard\s*\(/g;
  const rest = source.replace(CALL, '(');
  return [...source.matchAll(CALL)].map(([, to = '', handedOn]) => {
    if (handedOn) return true;
    const name = to.startsWith('{') ? /\brequestClose\b(?:\s*:\s*(\w+))?/.exec(to) : null;
    if (to.startsWith('{')) return name !== null && new RegExp(`\\b${name[1] ?? 'requestClose'}\\b`).test(rest);
    return to !== '' && new RegExp(`\\b${to}\\.requestClose\\b`).test(rest);
  });
};

const windows = listSourceFiles(['.tsx'])
  .filter((file) => file.startsWith('components/'))
  .map((file) => ({ file: file.slice('components/'.length), source: stripComments(readFileSync(join(WEB_SRC, file), 'utf8')) }))
  .filter(({ source }) => (WINDOW.test(source) && hasTextField(source)) || questions(source).some(hasTextField));
const withUnusedGuard = windows.filter(({ source }) => guardsUsed(source).includes(false)).map(({ file }) => file);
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

  it('takes a dialog written by hand for a window', () => {
    expect(WINDOW.test('<div ref={box} className="p-3" role="dialog"><textarea /></div>')).toBe(true);
    expect(WINDOW.test(`document.querySelector('[role="dialog"]')`)).toBe(false);
  });

  it('sees whether the requestClose of each guard is used', () => {
    expect(guardsUsed('useDiscardGuard({ dirty }); <Dialog onClose={onClose}>')).toEqual([false]);
    expect(guardsUsed('const { discardDialog } = useDiscardGuard({ dirty }); <Dialog onClose={onClose}>')).toEqual([false]);
    expect(guardsUsed('const { requestClose: leave, discardDialog } = useDiscardGuard({ dirty }); <Dialog onClose={onClose}>')).toEqual([false]);
    expect(guardsUsed('const { requestClose: leave } = useDiscardGuard({ dirty }); <Dialog onClose={leave}>')).toEqual([true]);
    expect(guardsUsed('const a = useDiscardGuard({}); const b = useDiscardGuard({}); <Dialog onClose={a.requestClose}>')).toEqual([true, false]);
    expect(guardsUsed('return { ...useDiscardGuard({ dirty }), started };')).toEqual([true]);
  });

  it('uses the requestClose of its guard, or stands in the list with a reason', () => {
    expect(
      withUnusedGuard.filter((file) => !(file in HOLDS_PAGE_ONLY)),
      'Hand `requestClose` of useDiscardGuard to the `onClose` of the window.',
    ).toEqual([]);
    expect(Object.keys(HOLDS_PAGE_ONLY).filter((file) => !withUnusedGuard.includes(file)), 'Remove these from HOLDS_PAGE_ONLY.').toEqual([]);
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
