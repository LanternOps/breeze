import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/lib/i18n';
import AutomationTriggerList, { type TriggerDraft } from './AutomationTriggerList';

vi.mock('@/hooks/useDefaultTimezone', () => ({ useDefaultTimezone: () => 'America/Denver' }));

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const ID_C = '33333333-3333-4333-8333-333333333333';
const ID_D = '44444444-4444-4444-8444-444444444444';

const schedule = (id: string | undefined, cron = '0 2 * * *'): TriggerDraft => ({
  ...(id ? { id } : {}),
  kind: 'schedule',
  cron,
  timezone: 'UTC',
});
const event = (id: string | undefined, eventType: string): TriggerDraft => ({
  ...(id ? { id } : {}),
  kind: 'event',
  eventType,
});

const ALL_EVENTS = ['device.offline', 'device.online', 'device.enrolled', 'alert.triggered', 'alert.resolved'];

function Harness({
  initial,
  quiet = 60,
  host = 'config_policy',
  disabled,
  onChange,
}: {
  initial: TriggerDraft[];
  quiet?: number;
  host?: 'config_policy' | 'flow';
  disabled?: boolean;
  onChange?: (triggers: TriggerDraft[], quiet: number) => void;
}) {
  const [state, setState] = useState({ triggers: initial, quiet });
  return (
    <AutomationTriggerList
      host={host}
      idPrefix="t"
      disabled={disabled}
      triggers={state.triggers}
      quietPeriodMinutes={state.quiet}
      onChange={(triggers, q) => {
        setState({ triggers, quiet: q });
        onChange?.(triggers, q);
      }}
    />
  );
}

describe('AutomationTriggerList', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('shows the manual-only state for an empty list', () => {
    render(<Harness initial={[]} />);
    expect(screen.getByTestId('t-empty')).toBeInTheDocument();
  });

  it('adds a schedule trigger without an id and keeps the quiet period', () => {
    const onChange = vi.fn();
    render(<Harness initial={[]} quiet={30} onChange={onChange} />);
    fireEvent.click(screen.getByTestId('t-add-schedule'));
    const [triggers, quiet] = onChange.mock.calls[0];
    expect(triggers).toHaveLength(1);
    expect(triggers[0].kind).toBe('schedule');
    expect(triggers[0].id).toBeUndefined();
    expect(triggers[0].timezone).toBe('America/Denver');
    expect(quiet).toBe(30);
    expect(screen.getByTestId('t-trigger-0-cron')).toBeInTheDocument();
  });

  it('shows the rate-limit note only when every trigger is an event', () => {
    const { unmount } = render(<Harness initial={[event(ID_A, 'device.offline')]} onChange={vi.fn()} />);
    expect(screen.getByTestId('event-rate-limit-note')).toBeInTheDocument();
    unmount();
    render(<Harness initial={[event(ID_A, 'device.offline'), schedule(ID_B)]} onChange={vi.fn()} />);
    expect(screen.queryByTestId('event-rate-limit-note')).toBeNull();
  });

  it('adds an event trigger on the first event type no trigger uses', () => {
    const onChange = vi.fn();
    render(<Harness initial={[event(ID_A, 'device.offline')]} onChange={onChange} />);
    fireEvent.click(screen.getByTestId('t-add-event'));
    expect(onChange.mock.calls[0][0][1]).toEqual({ kind: 'event', eventType: 'device.online' });
  });

  it('does not offer an event type another trigger already uses', () => {
    render(<Harness initial={[event(ID_A, 'device.offline'), event(ID_B, 'device.online')]} />);
    const options = Array.from(
      (screen.getByTestId('t-trigger-1-event') as HTMLSelectElement).options,
    ).map((o) => o.value);
    expect(options).toContain('device.online');
    expect(options).not.toContain('device.offline');
  });

  it('disables add schedule at three schedules but still allows an event', () => {
    render(
      <Harness initial={[schedule(ID_A), schedule(ID_B), schedule(ID_C)]} />,
    );
    expect(screen.getByTestId('t-add-schedule')).toBeDisabled();
    expect(screen.getByTestId('t-add-event')).not.toBeDisabled();
  });

  it('disables both add buttons at five triggers', () => {
    render(
      <Harness
        initial={[schedule(ID_A), schedule(ID_B), event(ID_C, 'device.offline'), event(ID_D, 'device.online'), event(undefined, 'alert.triggered')]}
      />,
    );
    expect(screen.getByTestId('t-add-schedule')).toBeDisabled();
    expect(screen.getByTestId('t-add-event')).toBeDisabled();
  });

  it('disables add event when every event type is used', () => {
    // Five event types is also the five-trigger cap, so the button is off either way;
    // the other add button proves which rule applies below.
    const all = ALL_EVENTS.map((e, i) => event(`${i}${i}${i}${i}${i}${i}${i}${i}-1111-4111-8111-111111111111`, e));
    render(<Harness initial={all} />);
    expect(screen.getByTestId('t-add-event')).toBeDisabled();
  });

  it('removes a non-last trigger without a confirmation', () => {
    const onChange = vi.fn();
    render(<Harness initial={[schedule(ID_A), event(ID_B, 'device.offline')]} onChange={onChange} />);
    fireEvent.click(screen.getByTestId('t-trigger-0-remove'));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0]).toEqual([event(ID_B, 'device.offline')]);
    expect(screen.queryByTestId('t-remove-last-confirm')).toBeNull();
  });

  it('asks before removing the last trigger, and removes on confirm only', () => {
    const onChange = vi.fn();
    render(<Harness initial={[schedule(ID_A)]} onChange={onChange} />);
    fireEvent.click(screen.getByTestId('t-trigger-0-remove'));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('t-remove-last-confirm'));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0]).toEqual([]);
    expect(screen.getByTestId('t-empty')).toBeInTheDocument();
  });

  it('keeps the trigger when the last-trigger confirmation is cancelled', () => {
    const onChange = vi.fn();
    render(<Harness initial={[schedule(ID_A)]} onChange={onChange} />);
    fireEvent.click(screen.getByTestId('t-trigger-0-remove'));
    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/i }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByTestId('t-trigger-0-cron')).toBeInTheDocument();
  });

  it('edits the cron expression and applies a preset, keeping the trigger id', () => {
    const onChange = vi.fn();
    render(<Harness initial={[schedule(ID_A)]} onChange={onChange} />);
    fireEvent.change(screen.getByTestId('t-trigger-0-cron'), { target: { value: '5 4 * * *' } });
    expect(onChange.mock.calls[0][0][0]).toEqual({ id: ID_A, kind: 'schedule', cron: '5 4 * * *', timezone: 'UTC' });
    fireEvent.click(screen.getByRole('button', { name: 'Every hour' }));
    expect(onChange.mock.calls[1][0][0].cron).toBe('0 * * * *');
  });

  it('shows a translated message for an invalid cron expression', () => {
    render(<Harness initial={[schedule(ID_A, 'every day')]} />);
    const error = screen.getByTestId('t-trigger-0-error');
    expect(error).toHaveTextContent(/five field cron/i);
    expect(error.textContent).not.toMatch(/must have 5 fields/);
  });

  it('shows a message for an event trigger with no event chosen', () => {
    render(<Harness initial={[event(ID_A, '')]} />);
    expect(screen.getByTestId('t-trigger-0-error')).toHaveTextContent(/choose an event/i);
  });

  it('shows no rate-limit note without a quiet period: the limit is for items that have one', () => {
    const { unmount } = render(<Harness initial={[event(ID_A, 'device.offline')]} quiet={0} />);
    expect(screen.queryByTestId('event-rate-limit-note')).toBeNull();
    fireEvent.change(screen.getByTestId('t-quiet-period'), { target: { value: '15' } });
    expect(screen.getByTestId('event-rate-limit-note')).toBeInTheDocument();
    unmount();
  });

  it.each(['config_policy', 'flow'] as const)('%s: says when the quiet period skips runs of the schedule, and sets it to 0', (host) => {
    const onChange = vi.fn();
    render(<Harness host={host} initial={[schedule(ID_A, '*/5 * * * *')]} quiet={60} onChange={onChange} />);
    expect(screen.getByTestId('t-quiet-skips')).toHaveTextContent('only 5 minutes apart');
    fireEvent.click(screen.getByTestId('t-quiet-skips-fix'));
    expect(onChange).toHaveBeenLastCalledWith([schedule(ID_A, '*/5 * * * *')], 0);
    expect(screen.queryByTestId('t-quiet-skips')).toBeNull();
  });

  it('says nothing about skipped runs when none is skipped', () => {
    render(<Harness initial={[schedule(ID_A, '0 * * * *')]} quiet={60} />);
    expect(screen.queryByTestId('t-quiet-skips')).toBeNull();
    fireEvent.change(screen.getByTestId('t-quiet-period'), { target: { value: '61' } });
    expect(screen.getByTestId('t-quiet-skips')).toHaveTextContent('60 minutes');
  });

  it('a reader is told, but not offered the change', () => {
    render(<Harness disabled initial={[schedule(ID_A, '*/5 * * * *')]} quiet={60} />);
    expect(screen.getByTestId('t-quiet-skips')).toBeInTheDocument();
    expect(screen.queryByTestId('t-quiet-skips-fix')).toBeNull();
  });

  it('edits the quiet period and reports an out-of-range value in plain words', () => {
    const onChange = vi.fn();
    render(<Harness initial={[]} onChange={onChange} />);
    const input = screen.getByTestId('t-quiet-period') as HTMLInputElement;
    expect(input.value).toBe('60');
    expect(screen.getByLabelText(/quiet period/i)).toBe(input);
    fireEvent.change(input, { target: { value: '15' } });
    expect(onChange.mock.calls[0][1]).toBe(15);
    expect(screen.queryByTestId('t-quiet-error')).toBeNull();
    fireEvent.change(input, { target: { value: '1441' } });
    expect(screen.getByTestId('t-quiet-error')).toHaveTextContent(/0 to 1440/);
    fireEvent.change(input, { target: { value: '1440' } });
    expect(screen.queryByTestId('t-quiet-error')).toBeNull();
    fireEvent.change(input, { target: { value: '0' } });
    expect(screen.queryByTestId('t-quiet-error')).toBeNull();
    fireEvent.change(input, { target: { value: '-1' } });
    expect(screen.getByTestId('t-quiet-error')).toBeInTheDocument();
  });

  it('says from when the quiet period counts and what 0 does, in every language', () => {
    const catalogs = import.meta.glob<{ configurationPolicies: { featureTabs: { automationTab: { quietPeriodHelp: string } } } }>(
      '../../../locales/*/policies.json', { eager: true, import: 'default' },
    );
    const texts = new Set<string>();
    for (const [locale, zero] of [
      ['en', '0: every trigger runs.'],
      ['de-DE', '0: Jeder Auslöser startet eine Ausführung.'],
      ['es-419', '0: se ejecuta con cada desencadenador.'],
      ['fr-CA', '0 : chaque déclencheur lance une exécution.'],
      ['fr-FR', '0 : chaque déclencheur lance une exécution.'],
      ['it-IT', '0: ogni trigger avvia un’esecuzione.'],
      ['pt-BR', '0: todo gatilho inicia uma execução.'],
      ['tr-TR', '0: her tetikleyici çalıştırır.'],
    ] as const) {
      const help = catalogs[`../../../locales/${locale}/policies.json`]!.configurationPolicies.featureTabs.automationTab.quietPeriodHelp;
      expect(help.endsWith(zero), `${locale}: ${help}`).toBe(true);
      texts.add(help);
    }
    expect(Object.keys(catalogs)).toHaveLength(8);
    // Every language has its own text; the two French ones share theirs.
    expect(texts.size).toBe(7);
    render(<Harness initial={[]} quiet={0} />);
    expect(screen.getByTestId('t-quiet-period')).toHaveValue(0);
    expect(document.getElementById('t-quiet-help')).toHaveTextContent('counted from the scheduled time or the event');
  });

  it('offers a webhook trigger once, and only on a flow', () => {
    const { unmount } = render(<Harness initial={[]} host="config_policy" />);
    expect(screen.queryByTestId('t-add-webhook')).toBeNull();
    unmount();
    const onChange = vi.fn();
    render(<Harness initial={[]} host="flow" onChange={onChange} />);
    fireEvent.click(screen.getByTestId('t-add-webhook'));
    // The flow host writes the stored flow trigger shape (#13824 B2b): a webhook names its auth mode.
    expect(onChange.mock.calls[0][0]).toEqual([{ kind: 'webhook', auth: 'hmac' }]);
    expect(screen.getByTestId('t-add-webhook')).toBeDisabled();
  });

  it('disables every control when disabled', () => {
    render(<Harness initial={[schedule(ID_A)]} disabled />);
    expect(screen.getByTestId('t-add-schedule')).toBeDisabled();
    expect(screen.getByTestId('t-add-event')).toBeDisabled();
    expect(screen.getByTestId('t-trigger-0-remove')).toBeDisabled();
    expect(screen.getByTestId('t-trigger-0-cron')).toBeDisabled();
    expect(screen.getByTestId('t-quiet-period')).toBeDisabled();
  });
});
