import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowFormTrigger, FlowIssue } from '@breeze/shared';
import { i18n } from '@/lib/i18n';
import AutomationTriggerList, { FlowTriggerList, validateTriggers, type TriggerDraft } from './AutomationTriggerList';

vi.mock('@/hooks/useDefaultTimezone', () => ({ useDefaultTimezone: () => 'America/Denver' }));

/** #13824 B2b: the triggers list hosted by the flow editor. */

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const ID_C = '33333333-3333-4333-8333-333333333333';

const scheduleA: FlowFormTrigger = { id: ID_A, kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' };
const eventB: FlowFormTrigger = { id: ID_B, kind: 'event', eventType: 'alert.triggered', filter: { severity: 'critical', count: 3, acknowledged: false } };
const webhookC: FlowFormTrigger = {
  id: ID_C, kind: 'webhook', auth: 'token', orgResolver: { path: 'body.customer.id', system: 'psa' }, devicePath: 'body.devices',
};

function Harness({
  initial,
  quiet = 60,
  partnerWide = false,
  issues = [],
  onChange,
}: {
  initial: FlowFormTrigger[];
  quiet?: number;
  partnerWide?: boolean;
  issues?: FlowIssue[];
  onChange?: (triggers: FlowFormTrigger[], quiet: number) => void;
}) {
  const [state, setState] = useState({ triggers: initial, quiet });
  return (
    <FlowTriggerList
      idPrefix="f"
      triggers={state.triggers}
      quietPeriodMinutes={state.quiet}
      partnerWide={partnerWide}
      issues={issues}
      onChange={(triggers, q) => {
        setState({ triggers, quiet: q });
        onChange?.(triggers, q);
      }}
    />
  );
}

const last = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls[fn.mock.calls.length - 1] as [FlowFormTrigger[], number];

describe('FlowTriggerList (host flow)', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
  });

  describe('nothing a stored trigger holds is dropped by an unrelated edit', () => {
    const all = [scheduleA, eventB, webhookC];
    const editQuiet = () => fireEvent.change(screen.getByTestId('f-quiet-period'), { target: { value: '15' } });
    const editCron = () => fireEvent.change(screen.getByTestId('f-trigger-0-cron'), { target: { value: '0 3 * * *' } });

    it.each([
      ['trigger ids', (t: FlowFormTrigger[]) => t.map((x) => x.id), [ID_A, ID_B, ID_C]],
      ['the event filter, numbers and booleans included', (t: FlowFormTrigger[]) => (t[1] as { filter: unknown }).filter, { severity: 'critical', count: 3, acknowledged: false }],
      ['the webhook auth mode', (t: FlowFormTrigger[]) => (t[2] as { auth: unknown }).auth, 'token'],
      ['the webhook organization resolver', (t: FlowFormTrigger[]) => (t[2] as { orgResolver: unknown }).orgResolver, { path: 'body.customer.id', system: 'psa' }],
      ['the webhook device path', (t: FlowFormTrigger[]) => (t[2] as { devicePath: unknown }).devicePath, 'body.devices'],
    ])('keeps %s', (_label, pick, expected) => {
      const onChange = vi.fn();
      render(<Harness initial={all} partnerWide onChange={onChange} />);
      editQuiet();
      expect(pick(last(onChange)[0])).toEqual(expected);
      editCron();
      expect(pick(last(onChange)[0])).toEqual(expected);
    });

    it('keeps a Breeze organization resolver on an organization flow, where the resolver fields are hidden', () => {
      const onChange = vi.fn();
      const hook: FlowFormTrigger = { kind: 'webhook', auth: 'hmac', orgResolver: { path: 'body.org', kind: 'breeze_org_id' } };
      render(<Harness initial={[hook]} onChange={onChange} />);
      expect(screen.queryByTestId('f-trigger-0-resolver-path')).toBeNull();
      editQuiet();
      expect(last(onChange)[0]).toEqual([hook]);
    });

    it('editing one webhook field keeps every other webhook field and the id', () => {
      const onChange = vi.fn();
      render(<Harness initial={[webhookC]} partnerWide onChange={onChange} />);
      fireEvent.change(screen.getByTestId('f-trigger-0-auth'), { target: { value: 'hmac' } });
      expect(last(onChange)[0]).toEqual([{ ...webhookC, auth: 'hmac' }]);
      fireEvent.change(screen.getByTestId('f-trigger-0-device-path'), { target: { value: 'body.ids' } });
      expect(last(onChange)[0]).toEqual([{ ...webhookC, auth: 'hmac', devicePath: 'body.ids' }]);
      fireEvent.change(screen.getByTestId('f-trigger-0-resolver-system'), { target: { value: 'crm' } });
      expect(last(onChange)[0]).toEqual([{ ...webhookC, auth: 'hmac', devicePath: 'body.ids', orgResolver: { path: 'body.customer.id', system: 'crm' } }]);
    });

    it('editing the event filter keeps the event type and the id', () => {
      const onChange = vi.fn();
      render(<Harness initial={[eventB]} onChange={onChange} />);
      fireEvent.change(screen.getByTestId('f-trigger-0-filter-0-value'), { target: { value: 'high' } });
      expect(last(onChange)[0]).toEqual([{ ...eventB, filter: { severity: 'high', count: 3, acknowledged: false } }]);
    });

    it('changing the event type keeps the filter and the id', () => {
      const onChange = vi.fn();
      render(<Harness initial={[eventB]} onChange={onChange} />);
      fireEvent.change(screen.getByTestId('f-trigger-0-event'), { target: { value: 'alert.resolved' } });
      expect(last(onChange)[0]).toEqual([{ ...eventB, eventType: 'alert.resolved' }]);
    });
  });

  it('a valid stored flow trigger list shows no error (validated by the flow schema, not the shared job trigger)', () => {
    render(<Harness initial={[scheduleA, eventB, webhookC]} partnerWide />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(validateTriggers('flow', [scheduleA, eventB, webhookC], 60)).toEqual({ triggerIssues: [], quietInvalid: false });
  });

  it('adds an event with an empty filter and a webhook with hmac auth, once', () => {
    const onChange = vi.fn();
    render(<Harness initial={[]} onChange={onChange} />);
    fireEvent.click(screen.getByTestId('f-add-event'));
    expect(last(onChange)[0]).toEqual([{ kind: 'event', eventType: 'device.online', filter: {} }]);
    fireEvent.click(screen.getByTestId('f-add-webhook'));
    expect(last(onChange)[0][1]).toEqual({ kind: 'webhook', auth: 'hmac' });
    expect(screen.getByTestId('f-add-webhook')).toBeDisabled();
  });

  it('offers the flow event catalogue, wider than the policy one', () => {
    render(<Harness initial={[{ kind: 'event', eventType: 'script.failed', filter: {} }]} />);
    const options = within(screen.getByTestId('f-trigger-0-event')).getAllByRole('option').map((o) => (o as HTMLOptionElement).value);
    expect(options).toEqual(expect.arrayContaining(['script.failed', 's1.threat_detected', 'policy.violation', 'device.online']));
  });

  it('edits the event filter: add, change key and value, remove', () => {
    const onChange = vi.fn();
    render(<Harness initial={[{ kind: 'event', eventType: 'device.online', filter: {} }]} onChange={onChange} />);
    fireEvent.click(screen.getByTestId('f-trigger-0-filter-add'));
    expect(last(onChange)[0][0]).toMatchObject({ filter: { field1: '' } });
    fireEvent.change(screen.getByTestId('f-trigger-0-filter-0-key'), { target: { value: 'siteName' } });
    fireEvent.change(screen.getByTestId('f-trigger-0-filter-0-value'), { target: { value: 'HQ' } });
    expect(last(onChange)[0][0]).toMatchObject({ filter: { siteName: 'HQ' } });
    fireEvent.click(screen.getByTestId('f-trigger-0-filter-0-remove'));
    expect(last(onChange)[0][0]).toMatchObject({ filter: {} });
  });

  it('a filter field name the schema refuses shows the filter sentence', () => {
    render(<Harness initial={[{ kind: 'event', eventType: 'device.online', filter: { '1 bad': 'x' } }]} />);
    expect(screen.getByTestId('f-trigger-0-error').textContent).toMatch(/filter field name/i);
  });

  it('edits the webhook auth mode', () => {
    const onChange = vi.fn();
    render(<Harness initial={[{ kind: 'webhook', auth: 'hmac' }]} onChange={onChange} />);
    fireEvent.change(screen.getByTestId('f-trigger-0-auth'), { target: { value: 'token' } });
    expect(last(onChange)[0]).toEqual([{ kind: 'webhook', auth: 'token' }]);
  });

  it('partner-wide: edits the organization resolver (system, then a Breeze organization id)', () => {
    const onChange = vi.fn();
    render(<Harness initial={[{ kind: 'webhook', auth: 'hmac' }]} partnerWide onChange={onChange} />);
    fireEvent.change(screen.getByTestId('f-trigger-0-resolver-path'), { target: { value: 'body.customer.id' } });
    fireEvent.change(screen.getByTestId('f-trigger-0-resolver-system'), { target: { value: 'psa' } });
    expect(last(onChange)[0]).toEqual([{ kind: 'webhook', auth: 'hmac', orgResolver: { path: 'body.customer.id', system: 'psa' } }]);
    fireEvent.change(screen.getByTestId('f-trigger-0-resolver-kind'), { target: { value: 'breeze_org_id' } });
    expect(last(onChange)[0]).toEqual([{ kind: 'webhook', auth: 'hmac', orgResolver: { path: 'body.customer.id', kind: 'breeze_org_id' } }]);
    expect(screen.queryByTestId('f-trigger-0-resolver-system')).toBeNull();
  });

  it('edits the device path; clearing it removes the field', () => {
    const onChange = vi.fn();
    render(<Harness initial={[{ kind: 'webhook', auth: 'hmac' }]} onChange={onChange} />);
    fireEvent.change(screen.getByTestId('f-trigger-0-device-path'), { target: { value: 'body.deviceIds' } });
    expect(last(onChange)[0]).toEqual([{ kind: 'webhook', auth: 'hmac', devicePath: 'body.deviceIds' }]);
    fireEvent.change(screen.getByTestId('f-trigger-0-device-path'), { target: { value: '' } });
    expect(last(onChange)[0]).toEqual([{ kind: 'webhook', auth: 'hmac' }]);
  });

  it('a device path the schema refuses shows the device path sentence', () => {
    render(<Harness initial={[{ kind: 'webhook', auth: 'hmac', devicePath: 'devices' }]} />);
    expect(screen.getByTestId('f-trigger-0-error').textContent).toMatch(/device/i);
  });

  it('a second webhook (from the Document tab) is named as the webhook limit', () => {
    const issues = validateTriggers('flow', [{ kind: 'webhook', auth: 'hmac' }, { kind: 'webhook', auth: 'token' }], 60).triggerIssues;
    expect(issues.map((i) => i.code)).toContain('webhookLimit');
  });

  it('uses the flow wording, not the configuration policy wording', () => {
    render(<Harness initial={[]} />);
    expect(screen.getByTestId('f-empty').textContent).toMatch(/flow/i);
    expect(screen.getByTestId('f-empty').textContent).not.toMatch(/automation/i);
    expect(screen.getByTestId('f-triggers').textContent).not.toMatch(/automation/i);
  });

  it('removing the last trigger asks first: the flow then runs only when started', () => {
    const onChange = vi.fn();
    render(<Harness initial={[scheduleA]} onChange={onChange} />);
    fireEvent.click(screen.getByTestId('f-trigger-0-remove'));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('f-remove-last-confirm'));
    expect(last(onChange)[0]).toEqual([]);
  });

  it('an event-only list carries the flow rate-limit note and each event says where its actions run', () => {
    render(<Harness initial={[{ kind: 'event', eventType: 'alert.triggered', filter: {} }]} />);
    expect(screen.getByTestId('f-flow-rate-limit-note')).toBeInTheDocument();
    expect(screen.getByTestId('f-trigger-0-no-device').textContent).toMatch(/no run starts/i);
  });

  it('shows a non-durable event delivery warning from validation', () => {
    const issues: FlowIssue[] = [{ code: 'event_dispatch_not_durable', severity: 'warning', message: 'Events are not durable here.' }];
    render(<Harness initial={[{ kind: 'event', eventType: 'device.online', filter: {} }]} issues={issues} />);
    expect(screen.getByTestId('flow-editor-event-unavailable').textContent).toMatch(/^This server is not set up to deliver every event reliably/);
  });

  it('the quiet period refuses a value out of range', () => {
    render(<Harness initial={[scheduleA]} quiet={2000} />);
    expect(screen.getByTestId('f-quiet-error')).toBeInTheDocument();
  });
});

describe('AutomationTriggerList (host config_policy) is unchanged by the flow host', () => {
  function PolicyHarness({ onChange }: { onChange: (t: TriggerDraft[], q: number) => void }) {
    const [state, setState] = useState<{ triggers: TriggerDraft[]; quiet: number }>({ triggers: [], quiet: 60 });
    return (
      <AutomationTriggerList
        host="config_policy"
        idPrefix="p"
        triggers={state.triggers}
        quietPeriodMinutes={state.quiet}
        onChange={(triggers, q) => {
          setState({ triggers, quiet: q });
          onChange(triggers, q);
        }}
      />
    );
  }

  it('adds a schedule and an event in the shared job trigger shape: no filter, no auth, policy catalogue and wording', async () => {
    await i18n.changeLanguage('en');
    const onChange = vi.fn();
    render(<PolicyHarness onChange={onChange} />);
    fireEvent.click(screen.getByTestId('p-add-schedule'));
    fireEvent.click(screen.getByTestId('p-add-event'));
    expect(last(onChange)[0]).toEqual([
      { kind: 'schedule', cron: '0 */6 * * *', timezone: 'America/Denver' },
      { kind: 'event', eventType: 'device.offline' },
    ]);
    const options = within(screen.getByTestId('p-trigger-1-event')).getAllByRole('option').map((o) => (o as HTMLOptionElement).value);
    expect(options).not.toContain('script.failed');
    expect(screen.queryByTestId('p-trigger-1-filter')).toBeNull();
    expect(screen.queryByTestId('p-add-webhook')).toBeNull();
    expect(screen.getByTestId('p-triggers').textContent).toMatch(/automation/i);
  });
});
