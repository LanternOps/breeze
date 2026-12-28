/**
 * Flows completion W01e (#12438) Task E3: the guided form as a whole.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pickEntity } from '../../configurationPolicies/featureTabs/entityPickerTestUtils';
import { compileFlowForm, triggersAllowTriggerDevice, type FlowFormTarget, type FlowFormTrigger, type FlowFormValues } from '@breeze/shared';
import { CHANNEL, MockDeviceTargetSelector, SCRIPT } from './formTestUtils';

vi.mock('../../filters/DeviceTargetSelector', () => ({ DeviceTargetSelector: MockDeviceTargetSelector }));
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth }));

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
  it('may be narrower than its widest field, so a phone cuts nothing', async () => {
    render(<Harness initial={base} onValues={() => {}} />);
    // jsdom has no layout: a fieldset is as wide as its content unless its minimum is taken away.
    expect(screen.getByTestId('flow-form-fieldset')).toHaveClass('min-w-0');
    expect(screen.getByTestId('flow-editor-form')).toHaveClass('grid-cols-1');
  });

  it('building the Job-form equivalent of a scheduled script with an on-failure notice compiles to the expected document', async () => {
    let last: FlowFormValues = base;
    render(<Harness initial={base} onValues={(v) => { last = v; }} />);
    fireEvent.change(screen.getByTestId('flow-form-name'), { target: { value: 'Nightly cleanup' } });
    fireEvent.change(screen.getByTestId('flow-form-trigger-0-cron'), { target: { value: '30 3 * * 1' } });
    fireEvent.click(screen.getByTestId('mock-target-groups'));
    await pickEntity(screen.getByTestId('flow-form-action-0-script'), 'Cleanup');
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

  const unset: FlowFormTarget = { kind: 'unset' };
  const all: FlowFormTarget = { kind: 'target', target: { type: 'all' } };

  /** The flow never reaches every device unless the person picked "All devices" (#14538 review). */
  function expectNeverAll(seen: FlowFormValues[]) {
    expect(seen.length).toBeGreaterThan(0);
    for (const v of seen) {
      expect(v.target).not.toEqual(all);
      if (!triggersAllowTriggerDevice(v.triggers)) expect(v.target.kind).not.toBe('trigger_device');
      expect(() => compileFlowForm(v)).not.toThrow();
    }
  }

  it('adding a schedule to an event-only flow on the triggering device leaves the target unset, never all devices; removing it again does not choose for the person', () => {
    const seen: FlowFormValues[] = [];
    render(<Harness initial={eventOnly} onValues={(v) => seen.push(v)} />);
    expect(screen.getByTestId('flow-form-target-trigger-device')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('flow-form-add-schedule'));
    expect(seen.at(-1)!.triggers.map((tr) => tr.kind)).toEqual(['event', 'schedule']);
    expect(seen.at(-1)!.target).toEqual(unset);
    expect(screen.getByTestId('flow-form-target-unset')).toBeInTheDocument();
    // The chooser opens with nothing selected: no picker until the person picks a kind of target.
    expect(screen.queryByTestId('mock-target-selector')).toBeNull();
    for (const mode of ['all', 'manual', 'groups', 'filter']) {
      expect(screen.getByTestId(`flow-form-target-pick-${mode}`)).toHaveAttribute('aria-pressed', 'false');
    }
    fireEvent.click(screen.getByTestId('flow-form-trigger-1-remove'));
    expect(seen.at(-1)!.triggers.map((tr) => tr.kind)).toEqual(['event']);
    expect(seen.at(-1)!.target).toEqual(unset);
    // The triggering device is offered, not chosen.
    expect(screen.getByTestId('flow-form-target-mode-trigger-device')).toHaveAttribute('aria-checked', 'false');
    expectNeverAll(seen);
  });

  it('adding a webhook to an event-only flow on the triggering device leaves the target unset', () => {
    const seen: FlowFormValues[] = [];
    render(<Harness initial={eventOnly} onValues={(v) => seen.push(v)} />);
    fireEvent.click(screen.getByTestId('flow-form-add-webhook'));
    expect(seen.at(-1)!.triggers.map((tr) => tr.kind)).toEqual(['event', 'webhook']);
    expect(seen.at(-1)!.target).toEqual(unset);
    expect(screen.getByTestId('flow-form-target-unset')).toBeInTheDocument();
    expectNeverAll(seen);
  });

  it('removing the last trigger of a flow on the triggering device leaves the target unset', () => {
    const seen: FlowFormValues[] = [];
    render(<Harness initial={eventOnly} onValues={(v) => seen.push(v)} />);
    fireEvent.click(screen.getByTestId('flow-form-trigger-0-remove'));
    fireEvent.click(screen.getByTestId('flow-form-remove-last-confirm'));
    expect(seen.at(-1)!.triggers).toEqual([]);
    expect(seen.at(-1)!.target).toEqual(unset);
    expect(screen.getByTestId('flow-form-target-unset')).toBeInTheDocument();
    expectNeverAll(seen);
  });

  it('"Devices you choose" opens the chooser with nothing selected; all devices only when the person picks it', () => {
    const seen: FlowFormValues[] = [];
    render(<Harness initial={eventOnly} onValues={(v) => seen.push(v)} />);
    fireEvent.click(screen.getByTestId('flow-form-target-mode-choose'));
    expect(seen.at(-1)!.target).toEqual(unset);
    expect(screen.getByTestId('flow-form-target-mode-choose')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('flow-form-target-unset')).toBeInTheDocument();
    expect(screen.queryByTestId('mock-target-selector')).toBeNull();
    expectNeverAll(seen);
    // An explicit choice of all devices stays possible.
    fireEvent.click(screen.getByTestId('flow-form-target-pick-all'));
    expect(seen.at(-1)!.target).toEqual(all);
    expect(screen.queryByTestId('flow-form-target-unset')).toBeNull();
    expect(screen.getByTestId('mock-target-selector')).toHaveAttribute('data-value', JSON.stringify({ type: 'all' }));
  });

  it('each kind of target in the chooser starts empty, never as all devices', () => {
    const starts: Record<string, FlowFormTarget> = {
      manual: { kind: 'target', target: { type: 'devices', deviceIds: [] } },
      groups: { kind: 'target', target: { type: 'groups', groupIds: [] } },
      filter: { kind: 'target', target: { type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: '' }] } } },
    };
    for (const [mode, expected] of Object.entries(starts)) {
      const seen: FlowFormValues[] = [];
      const { unmount } = render(<Harness initial={{ ...eventOnly, target: unset }} onValues={(v) => seen.push(v)} />);
      fireEvent.click(screen.getByTestId(`flow-form-target-pick-${mode}`));
      expect(seen.at(-1)!.target).toEqual(expected);
      unmount();
    }
  });

  it('pressing "Devices you choose" again never clears a target the person chose, or chooses one', () => {
    const groups: FlowFormTarget = { kind: 'target', target: { type: 'groups', groupIds: ['g'] } };
    for (const target of [groups, all, unset]) {
      const onValues = vi.fn();
      const { unmount } = render(<Harness initial={{ ...eventOnly, target }} onValues={onValues} />);
      fireEvent.click(screen.getByTestId('flow-form-target-mode-choose'));
      expect(onValues).not.toHaveBeenCalled();
      unmount();
    }
  });

  it('a partner-wide flow is offered all devices, groups and a filter in the chooser', () => {
    render(<Harness initial={{ ...eventOnly, target: unset }} partnerWide onValues={() => {}} />);
    expect(screen.getByTestId('flow-form-target-pick-all')).toBeInTheDocument();
    expect(screen.getByTestId('flow-form-target-pick-filter')).toBeInTheDocument();
    expect(screen.getByTestId('flow-form-target-pick-groups')).toBeInTheDocument();
    expect(screen.queryByTestId('flow-form-target-pick-manual')).toBeNull();
  });

  it('removing the schedule from a schedule and event flow on all devices keeps all devices (never narrowed behind the person\'s back)', () => {
    const seen: FlowFormValues[] = [];
    const start: FlowFormValues = { ...eventOnly, triggers: [{ kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }, ...eventOnly.triggers], target: all };
    render(<Harness initial={start} onValues={(v) => seen.push(v)} />);
    fireEvent.click(screen.getByTestId('flow-form-trigger-0-remove'));
    expect(seen.at(-1)!.triggers.map((tr) => tr.kind)).toEqual(['event']);
    expect(seen.at(-1)!.target).toEqual(all);
    // The triggering device is offered as an option only.
    expect(screen.getByTestId('flow-form-target-mode-trigger-device')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('flow-form-target-mode-choose')).toHaveAttribute('aria-checked', 'true');
  });

  describe('targetForTriggers', () => {
    const groups: FlowFormTarget = { kind: 'target', target: { type: 'groups', groupIds: ['g'] } };
    const schedule: FlowFormTrigger[] = [{ kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }];
    const webhook: FlowFormTrigger[] = [{ kind: 'webhook', auth: 'hmac' }];
    const mixed: FlowFormTrigger[] = [...schedule, ...eventOnly.triggers];
    it('a list where the triggering device names no device turns that target unset, never all devices', () => {
      for (const next of [schedule, webhook, mixed, []]) {
        expect(targetForTriggers(next, { kind: 'trigger_device' })).toEqual(unset);
      }
    });
    it('every valid target is kept as it is, whatever the list becomes', () => {
      for (const next of [schedule, webhook, mixed, [], eventOnly.triggers]) {
        for (const target of [all, groups, unset]) expect(targetForTriggers(next, target)).toEqual(target);
      }
      expect(targetForTriggers(eventOnly.triggers, { kind: 'trigger_device' })).toEqual({ kind: 'trigger_device' });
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
    expect(last.target).toEqual(unset);
    // An edit inside the event-only list does not choose devices for the person.
    fireEvent.click(screen.getByTestId('flow-form-add-event'));
    expect(last.target).toEqual(unset);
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

  it.each([
    ['a fault', 500],
    ['a refusal', 403],
  ])('%s of the channels is not "there are none" under On failure', async (_name, status) => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let failing = true;
    fetchWithAuth.mockImplementation(async (url: string) =>
      url.startsWith('/scripts') ? json({ data: [] }) : failing ? new Response('{}', { status }) : json({ data: [{ id: CHANNEL, name: 'Ops', type: 'email' }] }),
    );
    render(<Harness initial={base} onValues={() => {}} />);
    expect(screen.queryByTestId('flow-form-onfailure-no-channels')).toBeNull(); // not known yet
    if (status === 403) {
      expect(await screen.findByTestId('flow-form-onfailure-channels-denied')).toHaveTextContent(/permission/i);
      expect(screen.queryByTestId('flow-form-onfailure-channels-retry')).toBeNull();
    } else {
      expect(await screen.findByTestId('flow-form-onfailure-channels-failed')).toBeInTheDocument();
      failing = false;
      fireEvent.click(screen.getByTestId('flow-form-onfailure-channels-retry'));
      await waitFor(() => expect(screen.getByTestId('flow-form-onfailure-notify')).not.toBeDisabled());
      expect(screen.queryByTestId('flow-form-onfailure-channels-failed')).toBeNull();
    }
    expect(screen.queryByTestId('flow-form-onfailure-no-channels')).toBeNull();
    errSpy.mockRestore();
  });

  it('a read list without channels still says so', async () => {
    fetchWithAuth.mockImplementation(async () => json({ data: [] }));
    render(<Harness initial={base} onValues={() => {}} />);
    expect(await screen.findByTestId('flow-form-onfailure-no-channels')).toBeInTheDocument();
  });

  it('requests the script list with built-in scripts included', async () => {
    render(<Harness initial={base} onValues={() => {}} />);
    await waitFor(() => expect(fetchWithAuth.mock.calls.some(([u]) => /^\/scripts\?.*includeSystem=true/.test(u))).toBe(true));
  });

  it('offers a Retry that can be pressed in a flow that is only read, and nothing else', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchWithAuth.mockImplementation(async (url: string) => (url.startsWith('/scripts') ? json({ data: [] }) : new Response('{}', { status: 500 })));
    render(<FlowFormView values={base} onChange={vi.fn()} partnerWide={false} issues={[]} readOnly />);
    expect(await screen.findByTestId('flow-form-onfailure-channels-retry')).toBeEnabled();
    for (const mode of ['stop', 'continue', 'notify']) expect(screen.getByTestId(`flow-form-onfailure-${mode}`)).toBeDisabled();
    errSpy.mockRestore();
  });

  it('read-only renders every field disabled', () => {
    render(<FlowFormView values={{ ...base, name: 'x' }} onChange={vi.fn()} partnerWide={false} issues={[]} readOnly />);
    expect(screen.getByTestId('flow-form-name')).toBeDisabled();
    expect(screen.getByTestId('flow-form-fieldset')).toBeDisabled();
  });
});
