import '@/lib/i18n';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import { describe, it, expect } from 'vitest';
import MonitorConditionFields from './MonitorConditionFields';
import { defaultConditionFor } from './monitorKindFields';

function Host() {
  const form = useForm({
    defaultValues: { condition: defaultConditionFor('event_log') },
  });
  return (
    <FormProvider {...form}>
      <MonitorConditionFields kind="event_log" name="condition" />
    </FormProvider>
  );
}

// #8174 — the agent ships Information/Warning Application events only from an
// allowlisted provider set; the editor warns before save for anything else.
describe('MonitorConditionFields event_log collection warning (#8174)', () => {
  it('offers the info level', () => {
    render(<Host />);
    const level = screen.getByTestId('condition-field-level') as HTMLSelectElement;
    expect([...level.options].map((o) => o.value)).toContain('info');
  });

  it('shows no warning for the default application/error rule', () => {
    render(<Host />);
    expect(screen.queryByTestId('event-log-collection-warning')).toBeNull();
  });

  it('warns for an info-level Application source outside the allowlist', () => {
    render(<Host />);
    fireEvent.change(screen.getByTestId('condition-field-level'), { target: { value: 'info' } });
    fireEvent.change(screen.getByTestId('condition-field-sourcePattern'), { target: { value: 'Application Error' } });
    const warning = screen.getByTestId('event-log-collection-warning');
    expect(warning.textContent).toContain('Application Error');
    expect(warning.textContent).toContain('MsiInstaller');
    expect(warning.textContent).toContain('unless an Event Logs configuration policy lists it');
    expect(warning.textContent).toContain('Configuration policy → Event Logs → Application providers');
  });

  it('warns when an info-level Application rule names no source', () => {
    render(<Host />);
    fireEvent.change(screen.getByTestId('condition-field-level'), { target: { value: 'info' } });
    expect(screen.getByTestId('event-log-collection-warning').textContent).toContain('MsiInstaller');
    expect(screen.getByTestId('event-log-collection-warning').textContent).toContain('APCPBEAgent');
  });

  it('shows no warning for APC PowerChute warnings', () => {
    render(<Host />);
    fireEvent.change(screen.getByTestId('condition-field-level'), { target: { value: 'warning' } });
    fireEvent.change(screen.getByTestId('condition-field-sourcePattern'), { target: { value: 'APCPBEAgent' } });
    expect(screen.queryByTestId('event-log-collection-warning')).toBeNull();
  });

  it('clears the warning for an allowlisted provider', () => {
    render(<Host />);
    fireEvent.change(screen.getByTestId('condition-field-level'), { target: { value: 'info' } });
    fireEvent.change(screen.getByTestId('condition-field-sourcePattern'), { target: { value: 'MsiInstaller' } });
    expect(screen.queryByTestId('event-log-collection-warning')).toBeNull();
  });
});

describe('MonitorConditionFields event_log Event IDs (#14799)', () => {
  function Round({ initial, onValues }: { initial?: unknown; onValues: (v: unknown) => void }) {
    const form = useForm({ defaultValues: { condition: { ...defaultConditionFor('event_log'), ...(initial ? { eventIds: initial } : {}) } } });
    return (
      <FormProvider {...form}>
        <MonitorConditionFields kind="event_log" name="condition" />
        <button type="button" data-testid="dump" onClick={() => onValues(form.getValues('condition'))} />
      </FormProvider>
    );
  }

  it('shows an existing list as comma-separated text', () => {
    render(<Round initial={[4625, 4740]} onValues={() => {}} />);
    expect((screen.getByTestId('condition-field-eventIds') as HTMLInputElement).value).toBe('4625, 4740');
  });

  it('stores typed text as an integer array and leaves the key absent when emptied', () => {
    let last: any;
    render(<Round onValues={(v) => (last = v)} />);
    const input = screen.getByTestId('condition-field-eventIds');
    fireEvent.change(input, { target: { value: '4625, 4740, 4625' } });
    fireEvent.click(screen.getByTestId('dump'));
    expect(last.eventIds).toEqual([4625, 4740]);
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(screen.getByTestId('dump'));
    expect(last.eventIds).toBeUndefined();
  });
});

describe('MonitorConditionFields event_log Event IDs reload (#14799)', () => {
  it('re-shows the stored list when the form is reset after mount (an existing monitor loading)', async () => {
    let reset: (v: unknown) => void = () => {};
    function Loading() {
      const form = useForm({ defaultValues: { condition: defaultConditionFor('event_log') } });
      reset = (ids) => form.reset({ condition: { ...defaultConditionFor('event_log'), eventIds: ids } } as never);
      return (
        <FormProvider {...form}>
          <MonitorConditionFields kind="event_log" name="condition" />
        </FormProvider>
      );
    }
    render(<Loading />);
    expect((screen.getByTestId('condition-field-eventIds') as HTMLInputElement).value).toBe('');
    await act(async () => reset([4625, 4740]));
    expect((screen.getByTestId('condition-field-eventIds') as HTMLInputElement).value).toBe('4625, 4740');
  });

  it('keeps a trailing comma while typing', () => {
    render(<Host />);
    const input = screen.getByTestId('condition-field-eventIds') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '4625,' } });
    expect(input.value).toBe('4625,');
  });
});

describe('MonitorConditionFields event_log Event IDs validation message (#14799)', () => {
  it.each(['abc', '4625 4740', '-1', '70000'])('explains why %s is rejected', (text) => {
    render(<Host />);
    fireEvent.change(screen.getByTestId('condition-field-eventIds'), { target: { value: text } });
    expect(screen.getByTestId('condition-field-eventIds-error').textContent).toContain('65535');
  });

  it('shows no message for a valid list', () => {
    render(<Host />);
    fireEvent.change(screen.getByTestId('condition-field-eventIds'), { target: { value: '4625, 4740' } });
    expect(screen.queryByTestId('condition-field-eventIds-error')).toBeNull();
  });
});
