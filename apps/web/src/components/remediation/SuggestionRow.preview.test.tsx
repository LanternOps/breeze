import { render, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import '../../lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import SuggestionRow from './SuggestionRow';
import type { RemediationSuggestion } from './suggestionRowModel';

const h = vi.hoisted(() => ({ denied: new Set<string>() }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => !h.denied.has(`${r}:${a}`) }),
}));

const DEVICE = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const ID = /[0-9a-f]{8}-[0-9a-f]{4}/;
const suggestion: RemediationSuggestion = {
  id: 's-1', sourceType: 'alert', sourceId: '44444444-4444-4444-8444-444444444444', deviceId: DEVICE,
  targetType: 'builtin_action', builtinAction: 'disk_cleanup', scriptId: null, scriptTemplateId: null, playbookId: null,
  title: 'Clear the temporary files', rationale: 'The disk is nearly full.', expectedAction: 'Frees space.',
  riskTier: 'low', status: 'accepted', confidence: 0.9, parameters: {}, targetDeviceIds: [],
  elevationRequestId: null, scriptExecutionId: null,
};

const noop = () => {};
type Props = ComponentProps<typeof SuggestionRow>;
/** The answers of the preview, by their question. */
function preview(over: Partial<RemediationSuggestion> = {}, page: Pick<Props, 'device' | 'sourceTitle'> = {}) {
  render(
    <SuggestionRow
      suggestion={{ ...suggestion, ...over }}
      {...page}
    approvalStatus={undefined}
    editDraft={null}
    setEditDraft={noop}
    busy={{ updatingId: null, executingId: null, requestingApprovalId: null, votingId: null, markingDoneId: null }}
    reviewed={null}
    reviewedChoice=""
    onReviewedChoice={noop}
    savingReviewed={null}
    setSavingReviewed={noop}
    savingReviewedBusy={false}
    canManagePartnerWide
    onUpdate={noop}
    onBeginEdit={noop}
    onCancelEdit={noop}
    onSaveEdit={noop}
    onExecute={noop}
    onVote={noop}
    onMarkDone={noop}
    onRequestApproval={noop}
    onSaveReviewed={noop}
    onDraftScript={noop}
    />,
  );
  const box = screen.getByText('Execution preview').parentElement!;
  expect(box.textContent).not.toMatch(ID);
  return (term: string) => within(box).getByText(term).nextElementSibling as HTMLElement;
}

beforeEach(() => h.denied.clear());

describe('SuggestionRow — the execution preview names what it is about', () => {
  it('says the action once, by its name', () => {
    expect(preview()('Will run')).toHaveTextContent(/^Built-in action: Disk cleanup$/);
  });

  it('names the device and the alert that the page knows', () => {
    const answer = preview({}, { device: { id: DEVICE, name: 'FRONT-DESK-1' }, sourceTitle: 'Disk almost full' });
    expect(within(answer('Where')).getByRole('link', { name: 'FRONT-DESK-1' })).toHaveAttribute('href', `/devices/${DEVICE}`);
    expect(answer('Source')).toHaveTextContent(/^Disk almost full$/);
  });

  it('says it in words without a name', () => {
    const answer = preview({}, { device: { id: DEVICE, name: null } });
    expect(answer('Where')).toHaveTextContent(/^One device$/);
    expect(answer('Source')).toHaveTextContent(/^This alert$/);
  });

  it("never gives the page's device the name of another one", () => {
    const answer = preview({ targetDeviceIds: [OTHER] }, { device: { id: DEVICE, name: 'FRONT-DESK-1' } });
    expect(answer('Where')).toHaveTextContent(/^One device$/);
  });

  it('counts several devices', () => {
    expect(preview({ targetDeviceIds: [DEVICE, OTHER] })('Where')).toHaveTextContent(/^2 devices$/);
  });

  it('links nothing that the person may not open', () => {
    h.denied.add('devices:read').add('scripts:read');
    const answer = preview({ targetType: 'script', builtinAction: null, scriptId: OTHER });
    expect(answer('Will run')).toHaveTextContent(/^Script$/);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('shows an action that has no name yet as it came', () => {
    expect(preview({ builtinAction: 'new_action' })('Will run')).toHaveTextContent(/^Built-in action: new_action$/);
  });

  it('still says that the script is missing', () => {
    expect(preview({ targetType: 'script', builtinAction: null })('Will run')).toHaveTextContent('Script: script without a script ID');
  });
});

describe('SuggestionRow — the button that runs a built-in action', () => {
  it.each([
    ['disk_cleanup', 'Run: Disk cleanup'],
    ['restart_service', 'Run: Restart a service'],
    ['new_action', 'Run: new_action'],
  ])('%s: "%s", by the name that the preview shows', (builtinAction, name) => {
    preview({ builtinAction });
    expect(screen.getByRole('button', { name })).toBeEnabled();
  });
});
