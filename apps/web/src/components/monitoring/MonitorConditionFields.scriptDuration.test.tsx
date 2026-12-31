import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import { expect, it, vi } from 'vitest';
import MonitorConditionFields from './MonitorConditionFields';
import { defaultConditionFor } from './monitorKindFields';

vi.mock('@/lib/scriptsFetch', () => ({ fetchAllScripts: vi.fn(async () => ({ data: [] })) }));

function Harness({ submit }: { submit: (value: unknown) => void }) {
  const form = useForm({ defaultValues: { condition: defaultConditionFor('script') } });
  return (
    <FormProvider {...form}>
      <form onSubmit={form.handleSubmit(submit)}>
        <MonitorConditionFields kind="script" name="condition" />
        <button type="submit" data-testid="save">Save</button>
      </form>
    </FormProvider>
  );
}

it('a script monitor has an optional duration, with a hint about the run interval (#13083)', async () => {
  const submit = vi.fn();
  render(<Harness submit={submit} />);
  const input = screen.getByTestId('condition-field-durationMinutes') as HTMLInputElement;
  expect([input.value, input.min, input.max]).toEqual(['', '1', '1440']);
  const hint = screen.getByTestId('condition-field-hint-durationMinutes');
  expect(hint.textContent).toContain('shorter than the run interval means two failures in a row');
  expect(input.getAttribute('aria-describedby')).toBe(hint.id);

  const saved = async (value: string) => {
    submit.mockClear();
    fireEvent.change(input, { target: { value } });
    fireEvent.click(screen.getByTestId('save'));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    return submit.mock.calls[0]![0].condition;
  };
  expect(await saved('10')).toMatchObject({ durationMinutes: 10 });
  // Emptied again: absent, not null, which the schema would refuse.
  expect((await saved('')).durationMinutes).toBeUndefined();
});
