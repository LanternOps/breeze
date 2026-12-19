/**
 * Flows completion W01e (#12438) Task E3: the guided form as a whole.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { compileFlowForm, triggersAllowTriggerDevice, type FlowFormTarget, type FlowFormTrigger, type FlowFormValues } from '@breeze/shared';
import { CHANNEL, MockDeviceTargetSelector, SCRIPT } from './formTestUtils';

vi.mock('../../filters/DeviceTargetSelector', () => ({ DeviceTargetSelector: MockDeviceTargetSelector }));
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../../stores/auth', () => ({ fetchWithAuth }));

import { FlowFormView, targetForTriggers } from './FlowFormView';
import { resetFlowLookups } from '../flowLookups';

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

/** Holds the values like the editor does, and records every compiled document. */
function Harness({ initial, partnerWide = false, onValues }: { initial: FlowFormValues; partnerWide?: boolean; onValues: (v: FlowFormValues) => void }) {
  const [values, setValues] = useState(initial);
  return (
    <FlowFormView
      values={values}
      onChange={(v) => {
        setValues(v);
        onValues(v);
      }}
      partnerWide={partnerWide}
      issues={[]}
    />
  );
}

const base: FlowFormValues = {
  name: '',
  triggers: [{ kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }],
  quietPeriodMinutes: 60,
  target: { kind: 'target', target: { type: 'all' } },
  actions: [{ type: 'run_script', scriptId: '', whenOffline: 'queue' }],
  onFailure: { mode: 'stop' },
};

beforeEach(() => {
  resetFlowLookups();
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) =>
    url.startsWith('/scripts')
      ? json({ data: [{ id: SCRIPT, name: 'Cleanup' }] })
      : json({ data: [{ id: CHANNEL, name: 'Ops', type: 'email' }] }),
  );
});

describe('FlowFormView', () => {
  it('building the Job-form equivalent of a scheduled script with an on-failure notice compiles to the expected document', async () => {
    let last: FlowFormValues = base;
    render(<Harness initial={base} onValues={(v) => { last = v; }} />);
    fireEvent.change(screen.getByTestId('flow-form-name'), { target: { value: 'Nightly cleanup' } });
    fireEvent.change(screen.getByTestId('flow-form-trigger-0-cron'), { target: { value: '30 3 * * 1' } });
    fireEvent.click(screen.getByTestId('mock-target-groups'));
    await waitFor(() => expect(screen.getByTestId('flow-form-action-0-script')).toHaveTextContent('Cleanup'));
    fireEvent.change(screen.getByTestId('flow-form-action-0-script'), { target: { value: SCRIPT } });
    fireEvent.change(screen.getByTestId('flow-form-action-0-offline'), { target: { value: 'skip' } });
    await waitFor(() => expect(screen.getByTestId('flow-form-onfailure-notify')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('flow-form-onfailure-notify'));

    const expected: FlowFormValues = {
      name: 'Nightly cleanup',
      triggers: [{ kind: 'schedule', cron: '30 3 * * 1', timezone: 'UTC' }],
  quietPeriodMinutes: 60,
      target: { kind: 'target', target: { type: 'groups', groupIds: ['44444444-4444-4444-8444-444444444444'] } },
      actions: [{ type: 'run_script', scriptId: SCRIPT, whenOffline: 'skip' }],
      onFailure: { mode: 'notify', channelIds: [CHANNEL], notice: 'summary' },
    };
    expect(last).toEqual(expected);
    const doc = compileFlowForm(last);
    expect(doc.steps.map((s) => s.id)).toEqual(['a0_run_script', 'a0_failsummary_0']);
    expect(doc.steps[0].input).toMatchObject({ scriptId: SCRIPT, whenOffline: 'skip', target: expected.target.kind === 'target' ? expected.target.target : null });
  });

  const eventOnly: FlowFormValues = {
    ...base,
    triggers: [{ kind: 'event', eventType: 'device.online', filter: {} }],
    target: { kind: 'trigger_device' },
    actions: [{ type: 'run_script', scriptId: SCRIPT, whenOffline: 'queue' }],
  };

  it('adding a schedule to an event-only flow with a script action switches the target to all devices and asks the person to choose; removing it returns to the triggering device', () => {
    let last: FlowFormValues = eventOnly;
    render(<Harness initial={eventOnly} onValues={(v) => { last = v; }} />);
    expect(screen.getByTestId('flow-form-target-trigger-device')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('flow-form-add-schedule'));
    expect(last.triggers.map((tr) => tr.kind)).toEqual(['event', 'schedule']);
    expect(last.target).toEqual({ kind: 'target', target: { type: 'all' } });
    expect(screen.getByTestId('flow-form-target-choose')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('flow-form-trigger-1-remove'));
    expect(last.triggers.map((tr) => tr.kind)).toEqual(['event']);
    expect(last.target).toEqual({ kind: 'trigger_device' });
    expect(screen.queryByTestId('flow-form-target-choose')).toBeNull();
    expect(screen.getByTestId('flow-form-target-trigger-device')).toBeInTheDocument();
  });

  it('a mixed trigger list never hands up the triggering device as the target', () => {
    const seen: FlowFormValues[] = [];
    render(<Harness initial={eventOnly} onValues={(v) => seen.push(v)} />);
    fireEvent.click(screen.getByTestId('flow-form-add-schedule'));
    fireEvent.click(screen.getByTestId('flow-form-add-webhook'));
    fireEvent.click(screen.getByTestId('flow-form-trigger-1-remove'));
    expect(seen.length).toBeGreaterThan(0);
    for (const v of seen) {
      if (!triggersAllowTriggerDevice(v.triggers)) expect(v.target.kind).not.toBe('trigger_device');
      expect(() => compileFlowForm(v)).not.toThrow();
    }
  });

  describe('targetForTriggers', () => {
    const groups: FlowFormTarget = { kind: 'target', target: { type: 'groups', groupIds: ['g'] } };
    const all: FlowFormTarget = { kind: 'target', target: { type: 'all' } };
    const schedule: FlowFormTrigger[] = [{ kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }];
    const mixed: FlowFormTrigger[] = [...schedule, ...eventOnly.triggers];
    it('becoming event-only turns the untouched all-devices default into the triggering device', () => {
      expect(targetForTriggers(schedule, eventOnly.triggers, all)).toEqual({ kind: 'trigger_device' });
      expect(targetForTriggers([], eventOnly.triggers, all)).toEqual({ kind: 'trigger_device' });
    });
    it('becoming event-only keeps a group, filter or device target the person chose (#13841 review)', () => {
      expect(targetForTriggers(mixed, eventOnly.triggers, groups)).toEqual(groups);
    });
    it('an edit inside an event-only list keeps the target as it is', () => {
      expect(targetForTriggers(eventOnly.triggers, eventOnly.triggers, all)).toEqual(all);
      expect(targetForTriggers(eventOnly.triggers, eventOnly.triggers, { kind: 'trigger_device' })).toEqual({ kind: 'trigger_device' });
    });
    it('any other list turns the triggering device into all devices and keeps a real target', () => {
      expect(targetForTriggers(eventOnly.triggers, schedule, { kind: 'trigger_device' })).toEqual(all);
      expect(targetForTriggers(eventOnly.triggers, [], { kind: 'trigger_device' })).toEqual(all);
      expect(targetForTriggers(eventOnly.triggers, mixed, groups)).toEqual(groups);
    });
  });

  it('removing the schedule from a schedule and event flow keeps its group target, shown in the picker; the person may switch to the triggering device', () => {
    const groups: FlowFormTarget = { kind: 'target', target: { type: 'groups', groupIds: ['g'] } };
    let last: FlowFormValues = eventOnly;
    const start: FlowFormValues = { ...eventOnly, triggers: [{ kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }, ...eventOnly.triggers], target: groups };
    render(<Harness initial={start} onValues={(v) => { last = v; }} />);
    fireEvent.click(screen.getByTestId('flow-form-trigger-0-remove'));
    expect(last.triggers.map((tr) => tr.kind)).toEqual(['event']);
    expect(last.target).toEqual(groups);
    expect(screen.getByTestId('flow-form-target-mode-choose')).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByTestId('flow-form-target-trigger-device')).toBeNull();
    fireEvent.click(screen.getByTestId('flow-form-target-mode-trigger-device'));
    expect(last.target).toEqual({ kind: 'trigger_device' });
    expect(screen.getByTestId('flow-form-target-trigger-device')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('flow-form-target-mode-choose'));
    expect(last.target).toEqual({ kind: 'target', target: { type: 'all' } });
    // An edit inside the event-only list does not take the chosen devices away again.
    fireEvent.click(screen.getByTestId('flow-form-add-event'));
    expect(last.target).toEqual({ kind: 'target', target: { type: 'all' } });
  });

  it('adding a device action to a notification-only flow asks the person to choose a target', () => {
    const notifyOnly: FlowFormValues = {
      ...base,
      actions: [{ type: 'notify', channelId: CHANNEL, title: 't', message: 'm', severity: 'info' }],
    };
    render(<Harness initial={notifyOnly} onValues={() => {}} />);
    expect(screen.queryByTestId('mock-target-selector')).toBeNull();
    fireEvent.click(screen.getByTestId('flow-form-add-run_script'));
    expect(screen.getByTestId('flow-form-target-choose')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('mock-target-groups'));
    expect(screen.queryByTestId('flow-form-target-choose')).toBeNull();
  });

  it('a failed picker list is reported, and the other list still loads', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchWithAuth.mockImplementation(async (url: string) =>
      url.startsWith('/scripts') ? new Response('{}', { status: 403 }) : json({ data: [{ id: CHANNEL, name: 'Ops', type: 'email' }] }),
    );
    render(<Harness initial={base} onValues={() => {}} />);
    expect(await screen.findByTestId('flow-form-lists-failed')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('flow-form-onfailure-notify')).not.toBeDisabled());
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('requests the script list with built-in scripts included', async () => {
    render(<Harness initial={base} onValues={() => {}} />);
    await waitFor(() => expect(fetchWithAuth.mock.calls.some(([u]) => /^\/scripts\?.*includeSystem=true/.test(u))).toBe(true));
  });

  it('read-only renders every field disabled', () => {
    render(<FlowFormView values={{ ...base, name: 'x' }} onChange={vi.fn()} partnerWide={false} issues={[]} readOnly />);
    expect(screen.getByTestId('flow-form-name')).toBeDisabled();
    expect(screen.getByTestId('flow-form-fieldset')).toBeDisabled();
  });
});
