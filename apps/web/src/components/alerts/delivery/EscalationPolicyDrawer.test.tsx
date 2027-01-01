import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import EscalationPolicyDrawer from './EscalationPolicyDrawer';
import type { EditableEscalationPolicy } from './deliveryActions';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
import { fetchWithAuth } from '../../../stores/auth';
const validStep = { delayMinutes: 5, channelIds: ['ch'], userIds: [] };
function mount(steps: unknown = [validStep], unlisted?: (id: string) => 'deleted' | 'unknown') {
  const onSave = vi.fn();
  render(<EscalationPolicyDrawer open policy={{ id: 'ep', name: 'On-call', orgId: 'org', partnerId: null, steps } as EditableEscalationPolicy}
    channels={[{ id: 'ch', name: 'Email', type: 'email', enabled: true }]} unlisted={unlisted} orgId="org" ownerScope="organization" showOwnerScope={false}
    saving={false} onSave={onSave} onCancel={() => {}} onDirtyChange={() => {}} />);
  return onSave;
}
beforeEach(() => {
  vi.mocked(fetchWithAuth).mockResolvedValue({ ok: true, json: async () => ({ data: [] }) } as Response);
});
describe('legacy escalation steps (G1)', () => {
  it.each([
    ['missing channels', [{ delayMinutes: 5, userIds: ['user'] }], 5],
    ['null steps', null, 15],
    ['extra keys and string delay', [{ delayMinutes: '5', channelIds: ['ch'], extra: true }], 5],
    ['invalid arrays and repeat', [{ delayMinutes: 'bad', channelIds: 7, userIds: [3, 'user'], renotify: { everyMinutes: 5, maxTimes: 'bad' } }], 15],
    ['non-array steps', { length: 1 }, 15],
    ['null step', [null], 15],
  ])('repairs %s and tells the user', async (_, steps, delay) => {
    mount(steps);
    expect(screen.getByTestId('escalation-step-0-delay')).toHaveValue(delay);
    expect(screen.getByTestId('escalation-legacy-repaired')).toHaveTextContent('stored policy');
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
  });
  it('drops the obsolete repeat field and reports a repair', async () => {
    const currentStep = { ...validStep, renotify: { everyMinutes: 15, maxTimes: 1 } };
    const { renotify, ...step } = currentStep;
    const onSave = mount([{ ...step, repeat: renotify }]);
    expect(screen.getByTestId('escalation-legacy-repaired')).toHaveTextContent('stored policy');
    expect(screen.getByTestId('escalation-step-0-repeat')).not.toBeChecked();
    await waitFor(() => expect(screen.getByTestId('escalation-policy-drawer-save')).toBeEnabled());
    fireEvent.click(screen.getByTestId('escalation-policy-drawer-save'));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ steps: [validStep] }), { steps: [validStep] });
  });
  it('strips extra fields from the saved step', async () => {
    const onSave = mount([{ ...validStep, delayMinutes: '5', extra: true }]);
    await waitFor(() => expect(screen.getByTestId('escalation-policy-drawer-save')).toBeEnabled());
    fireEvent.click(screen.getByTestId('escalation-policy-drawer-save'));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ steps: [validStep] }), { steps: [validStep] });
  });
  it('does not show a notice for well-formed steps', async () => {
    mount();
    expect(screen.queryByTestId('escalation-legacy-repaired')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('escalation-policy-drawer-save')).toBeEnabled());
  });
});

it('to read only: every field is locked, and a recipient without a name still shows as one', async () => {
  render(<EscalationPolicyDrawer open readOnly policy={{ id: 'ep', name: 'On-call', orgId: 'org', partnerId: null, steps: [{ delayMinutes: 5, channelIds: ['ch', 'gone'], userIds: ['user'], renotify: { everyMinutes: 15, maxTimes: 1 } }] } as EditableEscalationPolicy}
    channels={[{ id: 'ch', name: 'Email', type: 'email', enabled: true }]} unlisted={() => 'deleted'} orgId="org" ownerScope="organization" showOwnerScope={false}
    saving={false} onSave={() => {}} onCancel={() => {}} onDirtyChange={() => {}} />);
  expect(await screen.findByRole('checkbox', { name: 'Unknown' })).toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'Deleted channel' })).toBeChecked();
  for (const box of screen.getAllByRole('checkbox')) expect(box).toBeDisabled();
  for (const field of ['escalation-name', 'escalation-step-0-delay', 'escalation-step-0-every', 'escalation-step-0-times']) expect(screen.getByTestId(field)).toHaveAttribute('readonly');
  expect(screen.queryByTestId('escalation-policy-missing')).toBeNull();
  expect(screen.getByTestId('escalation-policy-drawer-cancel')).toHaveTextContent('Close');
});

describe('inline escalation validation (G4)', () => {
  it.each([1441, 10080])('saves stored delay %s without repair (J2)', async (delayMinutes) => {
    const onSave = mount([{ ...validStep, delayMinutes }]);
    await waitFor(() => expect(screen.getByTestId('escalation-policy-drawer-save')).toBeEnabled());
    expect(screen.queryByTestId('escalation-legacy-repaired')).toBeNull();
    expect(screen.getByTestId('escalation-step-0-delay')).toHaveAttribute('max', '10080');
    expect(screen.queryByTestId('escalation-step-0-delay-error')).toBeNull();
    fireEvent.click(screen.getByTestId('escalation-policy-drawer-save'));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ steps: [{ ...validStep, delayMinutes }] }), {});
  });
  it.each([
    ['delay', 0, 'Enter a whole number from 1–10080 minutes (7 days).'],
    ['delay', 10081, 'Enter a whole number from 1–10080 minutes (7 days).'],
    ['every', 1441, 'Enter a whole number from 1–1440 minutes.'],
    ['times', 11, 'Enter a whole number from 1–10 times.'],
  ])('explains invalid %s=%s and clears when fixed', async (field, value, message) => {
    mount([{ ...validStep, renotify: { everyMinutes: 15, maxTimes: 1 } }]);
    await waitFor(() => expect(screen.getByTestId('escalation-policy-drawer-save')).toBeEnabled());
    const input = screen.getByTestId(`escalation-step-0-${field}`);
    fireEvent.change(input, { target: { value } });
    expect(screen.getByTestId('escalation-policy-drawer-save')).toBeDisabled();
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(document.getElementById(input.getAttribute('aria-describedby')!)).toHaveTextContent(message);
    fireEvent.change(input, { target: { value: 5 } });
    expect(screen.queryByText(message)).toBeNull();
    expect(input).not.toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByTestId('escalation-policy-drawer-save')).toBeEnabled();
  });
  it('explains a missing target and clears when fixed', async () => {
    mount([{ ...validStep, channelIds: [] }]);
    expect(screen.getByText('Select at least one channel or user per step.')).toBeInTheDocument();
    expect(screen.getByTestId('escalation-step-0-channel-ch')).toHaveAttribute('aria-invalid', 'true');
    fireEvent.click(screen.getByTestId('escalation-step-0-channel-ch'));
    expect(screen.queryByText('Select at least one channel or user per step.')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('escalation-policy-drawer-save')).toBeEnabled());
  });
  it('explains the policy notification limit and clears when fixed', async () => {
    mount(Array.from({ length: 5 }, () => ({ ...validStep, renotify: { everyMinutes: 15, maxTimes: 10 } })));
    const message = screen.getByTestId('escalation-policy-limit-error');
    expect(message).toHaveTextContent('A policy can send at most 50 notifications.');
    const save = screen.getByTestId('escalation-policy-drawer-save');
    expect(save).toBeDisabled();
    expect(save.getAttribute('aria-describedby')!.split(' ')).toContain(message.id);
    expect(screen.getByTestId('escalation-policy-drawer-footer')).toContainElement(message);
    fireEvent.change(screen.getByTestId('escalation-step-0-times'), { target: { value: 5 } });
    expect(screen.queryByText('A policy can send at most 50 notifications.')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('escalation-policy-drawer-save')).toBeEnabled());
  });
});

it('keeps the footer outside the scrollable escalation body (G5)', async () => {
  mount();
  const body = screen.getByTestId('escalation-policy-drawer-body');
  const footer = screen.getByTestId('escalation-policy-drawer-footer');
  expect(body).toHaveClass('flex-1', 'overflow-y-auto');
  expect(body).not.toContainElement(footer);
  expect(body.parentElement).toBe(footer.parentElement);
  expect(footer).toContainElement(screen.getByTestId('escalation-policy-drawer-save'));
  await waitFor(() => expect(screen.getByTestId('escalation-policy-drawer-save')).toBeEnabled());
});

it('says beside Save what the policy still needs', async () => {
  mount([{ ...validStep, channelIds: [] }, validStep, { ...validStep, delayMinutes: 0 }]);
  const save = screen.getByTestId('escalation-policy-drawer-save');
  await waitFor(() => expect(save).toHaveAccessibleDescription('Correct the steps with a message in red: 1.'));
  fireEvent.change(screen.getByTestId('escalation-name'), { target: { value: ' ' } });
  fireEvent.change(screen.getByTestId('escalation-step-1-delay'), { target: { value: 0 } });
  expect(save).toBeDisabled();
  expect(save).toHaveAccessibleDescription('Enter a name. Correct the steps with a message in red: 1, 2.');
});

it('a deleted channel of a step is marked for a person who may edit, and can be taken out', async () => {
  const onSave = mount([{ ...validStep, channelIds: ['ch', 'gone'] }], () => 'deleted');
  const deleted = screen.getByRole('checkbox', { name: 'Deleted channel' });
  expect(deleted).toBeChecked();
  expect(deleted).toBeEnabled();
  await waitFor(() => expect(screen.getByTestId('escalation-policy-drawer-save')).toBeEnabled());
  fireEvent.click(deleted);
  expect(screen.queryByRole('checkbox', { name: 'Deleted channel' })).toBeNull();
  // The box that had the focus is gone: the step keeps it.
  expect(screen.getByTestId('escalation-step-0')).toContainElement(document.activeElement as HTMLElement);
  fireEvent.click(screen.getByTestId('escalation-policy-drawer-save'));
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ steps: [validStep] }), { steps: [validStep] });
});
