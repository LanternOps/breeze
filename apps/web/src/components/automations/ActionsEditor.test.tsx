import '@/lib/i18n';
import { render, screen, fireEvent } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import { describe, it, expect } from 'vitest';
import { pickedEntity } from '../configurationPolicies/featureTabs/entityPickerTestUtils';
import ActionsEditor from './ActionsEditor';

function Host({ allowAiTriage = false }: { allowAiTriage?: boolean }) {
  const form = useForm({ defaultValues: { actions: [{ type: 'run_script' }] } });
  return (
    <FormProvider {...form}>
      <ActionsEditor name="actions" allowAiTriage={allowAiTriage} />
      <output data-testid="count">{form.watch('actions').length}</output>
    </FormProvider>
  );
}

describe('ActionsEditor filter selects accessible name (#7156)', () => {
  it('gives the action type and script selects a real accessible name', () => {
    render(<Host />);
    expect(screen.getByRole('combobox', { name: 'Action type' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Script Select a script...' })).toBeInTheDocument();
  });

  it('gives the notification-channel select a real accessible name', () => {
    function NotifyHost() {
      const form = useForm({ defaultValues: { actions: [{ type: 'send_notification' }] } });
      return (
        <FormProvider {...form}>
          <ActionsEditor name="actions" />
        </FormProvider>
      );
    }
    render(<NotifyHost />);
    expect(screen.getByRole('combobox', { name: 'Notification Channel' })).toBeInTheDocument();
  });

  it('gives the alert-severity select a real accessible name', () => {
    function AlertHost() {
      const form = useForm({ defaultValues: { actions: [{ type: 'create_alert' }] } });
      return (
        <FormProvider {...form}>
          <ActionsEditor name="actions" />
        </FormProvider>
      );
    }
    render(<AlertHost />);
    expect(screen.getByRole('combobox', { name: 'Severity' })).toBeInTheDocument();
  });

  it('gives the software-catalog select a real accessible name', () => {
    function DeployHost() {
      const form = useForm({ defaultValues: { actions: [{ type: 'deploy_software' }] } });
      return (
        <FormProvider {...form}>
          <ActionsEditor name="actions" />
        </FormProvider>
      );
    }
    render(<DeployHost />);
    expect(screen.getByRole('combobox', { name: 'Software' })).toBeInTheDocument();
  });
});

describe('ActionsEditor (#5289)', () => {
  it('adds and removes actions through the form context', () => {
    render(<Host />);
    fireEvent.click(screen.getByRole('button', { name: /add action/i }));
    expect(screen.getByTestId('count').textContent).toBe('2');
    fireEvent.click(screen.getAllByRole('button', { name: /remove action/i })[0]);
    expect(screen.getByTestId('count').textContent).toBe('1');
  });

  it('offers ai_triage only when allowed', () => {
    const { unmount } = render(<Host />);
    expect(screen.queryByRole('option', { name: /ai triage/i })).toBeNull();
    unmount();
    render(<Host allowAiTriage />);
    expect(screen.getByRole('option', { name: /ai triage/i })).toBeInTheDocument();
  });

  it('hides the "when offline" control in compact mode', () => {
    function CompactHost() {
      const form = useForm({ defaultValues: { responses: [{ type: 'run_script' }] } });
      return (
        <FormProvider {...form}>
          <ActionsEditor name="responses" compact />
        </FormProvider>
      );
    }
    render(<CompactHost />);
    expect(screen.queryByTestId('action-0-when-offline-select')).toBeNull();
  });

  it('allows removing down to zero rows when minItems is not set', () => {
    function ZeroHost() {
      const form = useForm({ defaultValues: { recurrenceActions: [{ type: 'run_script' }] } });
      return (
        <FormProvider {...form}>
          <ActionsEditor name="recurrenceActions" />
          <output data-testid="count">{form.watch('recurrenceActions').length}</output>
        </FormProvider>
      );
    }
    render(<ZeroHost />);
    fireEvent.click(screen.getByRole('button', { name: /remove action/i }));
    expect(screen.getByTestId('count').textContent).toBe('0');
  });

  it('disables remove at exactly minItems (regression: AutomationForm passes minItems={1} so a Jobs automation can never ship with zero actions)', () => {
    function MinItemsHost() {
      const form = useForm({ defaultValues: { actions: [{ type: 'run_script' }] } });
      return (
        <FormProvider {...form}>
          <ActionsEditor name="actions" minItems={1} />
          <output data-testid="count">{form.watch('actions').length}</output>
        </FormProvider>
      );
    }
    render(<MinItemsHost />);
    // At the floor: the remove button on the only row must be disabled.
    expect(screen.getByRole('button', { name: /remove action/i })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /remove action/i }));
    expect(screen.getByTestId('count').textContent).toBe('1');

    // Above the floor: remove is enabled and works normally.
    fireEvent.click(screen.getByRole('button', { name: /add action/i }));
    expect(screen.getAllByRole('button', { name: /remove action/i })[0]).not.toBeDisabled();
    fireEvent.click(screen.getAllByRole('button', { name: /remove action/i })[0]);
    expect(screen.getByTestId('count').textContent).toBe('1');
  });
});

describe('ActionsEditor stored values that are not in the list (#14905)', () => {
  function StoredHost({ listed }: { listed: boolean }) {
    const form = useForm({
      defaultValues: { actions: [{ type: 'run_script', scriptId: 's-far' }, { type: 'deploy_software', catalogId: 'c-far' }] },
    });
    return (
      <FormProvider {...form}>
        <ActionsEditor
          name="actions"
          scripts={listed ? [{ id: 's-far', name: 'Far script' }] : [{ id: 's-1', name: 'First' }]}
          softwareCatalog={listed ? [{ id: 'c-far', name: 'Far title' }] : []}
        />
        <output data-testid="values">{JSON.stringify(form.watch('actions'))}</output>
      </FormProvider>
    );
  }
  const shown = (name: string) =>
    (screen.getByRole('combobox', { name }) as HTMLSelectElement).selectedOptions[0]?.textContent;

  it('shows the id, keeps the value, and shows the name once the list holds it', () => {
    const { rerender } = render(<StoredHost listed={false} />);
    expect(pickedEntity(screen.getByTestId('action-0-script'))).toBe('s-far');
    expect(shown('Software')).toBe('c-far');
    rerender(<StoredHost listed />);
    expect(pickedEntity(screen.getByTestId('action-0-script'))).toBe('Far script');
    expect(shown('Software')).toBe('Far title');
    expect(screen.getByTestId('values')).toHaveTextContent('"scriptId":"s-far"');
    expect(screen.getByTestId('values')).toHaveTextContent('"catalogId":"c-far"');
  });
});

describe('ActionsEditor: the labels name their fields', () => {
  it.each([
    ['create_alert', 'Message'],
    ['execute_command', 'Command'],
  ])('%s', (type, label) => {
    function ActionHost() {
      const form = useForm({ defaultValues: { actions: [{ type }] } });
      return (
        <FormProvider {...form}>
          <ActionsEditor name="actions" />
        </FormProvider>
      );
    }
    render(<ActionHost />);
    expect(screen.getByRole('textbox', { name: label })).toBeInTheDocument();
  });

  it('keeps two editors on one page apart', () => {
    function TwoEditors() {
      const command = [{ type: 'execute_command', command: '' }];
      const form = useForm({ defaultValues: { responses: command, recurrenceActions: command } });
      return (
        <FormProvider {...form}>
          <section data-testid="first"><ActionsEditor name="responses" /></section>
          <section data-testid="second"><ActionsEditor name="recurrenceActions" /></section>
        </FormProvider>
      );
    }
    render(<TwoEditors />);
    const [first, second] = screen.getAllByLabelText('Command');
    expect(screen.getByTestId('first')).toContainElement(first!);
    expect(screen.getByTestId('second')).toContainElement(second!);
  });
});

describe('two lists of actions in one form', () => {
  const ROWS = ['run_script', 'send_notification', 'create_alert', 'execute_command', 'deploy_software'];
  function TwoLists() {
    const form = useForm({ defaultValues: { responses: ROWS.map((type) => ({ type })), recurrenceActions: ROWS.map((type) => ({ type })) } });
    return (
      <FormProvider {...form}>
        <section data-testid="first"><ActionsEditor name="responses" /></section>
        <section data-testid="second"><ActionsEditor name="recurrenceActions" /></section>
      </FormProvider>
    );
  }

  it('every id is there once, and each label belongs to a field of its own list', () => {
    render(<TwoLists />);
    const ids = [...document.querySelectorAll('[id]')].map((element) => element.id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    for (const list of ['first', 'second']) {
      const labels = [...screen.getByTestId(list).querySelectorAll('label')];
      expect(labels.length).toBeGreaterThan(ROWS.length);
      for (const label of labels) expect(screen.getByTestId(list)).toContainElement(label.control);
    }
  });
});
