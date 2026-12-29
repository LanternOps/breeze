import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import { expect, it, vi } from 'vitest';
import MonitorConditionFields from './MonitorConditionFields';
import { defaultConditionFor } from './monitorKindFields';

function Harness({ submit }: { submit: (value: unknown) => void }) {
  const form = useForm({ defaultValues: { condition: defaultConditionFor('disk_runway') } });
  return (
    <FormProvider {...form}>
      <form onSubmit={form.handleSubmit(submit)}>
        <MonitorConditionFields kind="disk_runway" name="condition" />
        <button type="submit" data-testid="save">Save</button>
      </form>
    </FormProvider>
  );
}

it('edits withinDays, defaulting to 30, with its hint', async () => {
  const submit = vi.fn();
  render(<Harness submit={submit} />);
  expect(screen.getByText('Projected to fill within (days)')).toBeTruthy();
  expect(screen.getByTestId('condition-field-hint-withinDays').textContent).toContain('once a day');
  const input = screen.getByTestId('condition-field-withinDays') as HTMLInputElement;
  expect([input.value, input.min, input.max]).toEqual(['30', '1', '365']);
  fireEvent.change(input, { target: { value: '14' } });
  fireEvent.click(screen.getByTestId('save'));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(submit.mock.calls[0]![0].condition).toEqual({ withinDays: 14 });
});
