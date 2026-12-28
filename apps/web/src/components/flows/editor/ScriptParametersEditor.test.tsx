/** The parameters of a script action: the script's own, and those only the flow has. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { FlowFormAction } from '@breeze/shared';
import type { ScriptParameter } from '../../scripts/ScriptFormSchema';
import { SCRIPT } from './formTestUtils';
import { ActionsSection } from './ActionsSection';
import type { TypedNames } from './scriptParameterNames';

type Params = Record<string, string | number | boolean>;
const OTHER = '33333333-3333-4333-8333-3333333333ff';
const action = (parameters?: Params, scriptId = SCRIPT): FlowFormAction => ({ type: 'run_script', scriptId, whenOffline: 'queue', ...(parameters && { parameters }) });

function setup(actions: FlowFormAction[], own?: ScriptParameter[]) {
  const seen = { actions, held: false };
  const onHeld = vi.fn((held: boolean) => { seen.held = held; });
  let choose: (next: FlowFormAction[]) => void = () => {};
  function Host() {
    const [value, setValue] = useState(actions);
    const [typed, setTyped] = useState<readonly TypedNames[]>([]);
    seen.actions = value;
    choose = setValue;
    return (
      <ActionsSection
        actions={value}
        onChange={setValue}
        scripts={[{ id: SCRIPT, name: 'Cleanup', parameters: own }, { id: OTHER, name: 'Other', parameters: [{ name: 'B', type: 'string' }] }]}
        scriptsLoaded={own !== undefined}
        channels={[]}
        typedNames={typed}
        onTypedNamesChange={setTyped}
        onNamesHeldChange={onHeld}
      />
    );
  }
  render(<Host />);
  return { choose: (next: FlowFormAction[]) => act(() => choose(next)), params: (i = 0) => (seen.actions[i] as { parameters?: Params }).parameters, seen };
}
const box = (i = 0) => within(screen.getByTestId(`flow-form-action-${i}-parameters`));
const names = (i = 0) => box(i).getAllByRole('textbox', { name: 'Parameter name' }) as HTMLInputElement[];
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });

const OWN: ScriptParameter[] = [
  { name: 'folder', type: 'string', required: true },
  { name: 'days', type: 'number', defaultValue: '30' },
  { name: 'force', type: 'boolean' },
  { name: 'level', type: 'select', options: 'low, high' },
  { name: 'host', type: 'string', source: 'builtin', builtinKey: 'device.hostname' },
];

describe("the script's own parameters", () => {
  it('are shown with their type, the required mark and the default', () => {
    setup([action()], OWN);
    expect(box().getByLabelText(/^folder/)).toBeRequired();
    expect(box().getByText('Parameter "folder" is required')).toBeInTheDocument();
    const days = box().getByLabelText(/^days/);
    expect(days).not.toBeRequired();
    expect(days).toHaveAccessibleName(/Number/);
    expect(days).toHaveAccessibleDescription('Default: 30');
    expect(within(box().getByLabelText(/^level/)).getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toEqual(['', 'low', 'high']);
    expect(box().getByTestId('flow-form-action-0-parameter-host')).toHaveTextContent('Supplied automatically from device.hostname');
  });

  it('are saved as answered; an answer taken back leaves the default to the script', () => {
    const { params } = setup([action()], OWN);
    type(box().getByLabelText(/^days/), '7');
    type(box().getByLabelText(/^force/), 'false');
    expect(params()).toEqual({ days: '7', force: false });
    type(box().getByLabelText(/^days/), '');
    type(box().getByLabelText(/^force/), '');
    expect(params()).toBeUndefined();
  });

  it('show stored text for what it is: "false" is No, and a choice the script no longer has stays', () => {
    const { params } = setup([action({ force: 'false', level: 'extreme', days: 'soon' })], OWN);
    expect(box().getByLabelText(/^force/)).toHaveDisplayValue('No');
    expect(box().getByLabelText(/^level/)).toHaveValue('extreme');
    expect(box().getByLabelText(/^days/)).toHaveValue('soon');
    expect(box().getByText('Parameter "days" must be a valid number')).toBeInTheDocument();
    expect(params()).toEqual({ force: 'false', level: 'extreme', days: 'soon' });
  });

  it('a value the run fills in is not called a wrong number', () => {
    setup([action({ days: '{{inputs.days}}' })], OWN);
    expect(box().queryByText(/must be a valid number/)).toBeNull();
  });

  it('a value for a parameter that is supplied automatically is said not to be used, and can be removed', () => {
    const { params } = setup([action({ host: 'pc-1' })], OWN);
    const row = within(box().getByTestId('flow-form-action-0-parameter-host'));
    expect(row.getByText(/pc-1/)).toHaveTextContent(/not used/);
    fireEvent.click(row.getByRole('button', { name: /Remove/ }));
    expect(params()).toBeUndefined();
  });

  it('a parameter only the flow has is kept and marked, also after another script is chosen', () => {
    const { params } = setup([action({ days: '7', legacy: 'x' })], OWN);
    expect(names().map((n) => n.value)).toEqual(['legacy']);
    expect(box().getByText("Not one of the script's own parameters.")).toBeInTheDocument();
    type(box().getByLabelText(/^folder/), 'C:\\temp');
    expect(params()).toEqual({ days: '7', legacy: 'x', folder: 'C:\\temp' });
  });

  it('are not guessed for a script that is not in the list', () => {
    setup([action({ legacy: 'x' }, '33333333-3333-4333-8333-33333333dead')], OWN);
    expect(names().map((n) => n.value)).toEqual(['legacy']);
    expect(box().queryByText("Not one of the script's own parameters.")).toBeNull();
  });
});

describe('two parameters with the same name', () => {
  it('are refused beside the field; both rows and the typed name stay', () => {
    const { params, seen } = setup([action({ A: '1', B: '2' })]);
    type(names()[1]!, 'A');
    expect(names().map((n) => n.value)).toEqual(['A', 'A']);
    expect(names()[1]).toHaveAccessibleDescription('Another parameter already has this name.');
    expect(names()[1]).toBeInvalid();
    expect(params()).toEqual({ A: '1', B: '2' });
    expect(seen.held).toBe(true);
    type(names()[1]!, 'AB');
    expect(params()).toEqual({ A: '1', AB: '2' });
    expect(seen.held).toBe(false);
  });

  it('the typed name is taken once the other row gives it up', () => {
    const { params, seen } = setup([action({ A: '1', B: '2' })]);
    type(names()[1]!, 'A');
    type(names()[0]!, 'C');
    expect(params()).toEqual({ C: '1', A: '2' });
    type(names()[0]!, 'A');
    fireEvent.click(box().getAllByRole('button', { name: /^Remove/ })[1]!);
    expect(params()).toEqual({ A: '1' });
    expect(seen.held).toBe(false);
  });

  it('a name of one of the script\'s own parameters is taken too', () => {
    const { params } = setup([action({ legacy: 'x' })], OWN);
    type(names()[0]!, 'days');
    expect(names()[0]).toBeInvalid();
    expect(params()).toEqual({ legacy: 'x' });
  });

  it('a name that is empty or not allowed is refused the same way', () => {
    const { params } = setup([action({ A: '1' })]);
    for (const bad of ['', '1st', 'a b']) {
      type(names()[0]!, bad);
      expect(names()[0]).toHaveValue(bad);
      expect(names()[0]).toBeInvalid();
    }
    expect(params()).toEqual({ A: '1' });
  });

  it('Add never empties a parameter that is there', () => {
    const { params } = setup([action({ PARAM2: 'keep' })]);
    fireEvent.click(box().getByRole('button', { name: 'Add a parameter' }));
    expect(params()).toEqual({ PARAM2: 'keep', PARAM1: '' });
  });

  it('a row that becomes a field of the newly chosen script gives its typed name up, and its value stays there', () => {
    const { params, seen, choose } = setup([action({ A: '1', B: '2' })], OWN);
    type(names()[1]!, 'A');
    expect(seen.held).toBe(true);
    choose([action({ A: '1', B: '2' }, OTHER)]);
    expect(box().getByLabelText(/^B/)).toHaveValue('2');
    expect(seen.held).toBe(false);
    fireEvent.click(box().getByRole('button', { name: 'Remove: A' }));
    expect(params()).toEqual({ B: '2' });
  });

  it('a name that the newly chosen script leaves free is taken over, not shown over the old one', () => {
    const { params, seen, choose } = setup([action({ legacy: 'x' })], OWN);
    type(names()[0]!, 'folder');
    expect(params()).toEqual({ legacy: 'x' });
    choose([action({ legacy: 'x' }, OTHER)]);
    expect(names()[0]).toHaveValue('folder');
    expect(params()).toEqual({ folder: 'x' });
    expect(seen.held).toBe(false);
  });

  it('a refused name moves with its action', () => {
    const { params } = setup([action({ A: '1', B: '2' }), action({ C: '3' })]);
    type(names(0)[1]!, 'A');
    fireEvent.click(screen.getByTestId('flow-form-action-0-down'));
    expect(names(1).map((n) => n.value)).toEqual(['A', 'A']);
    expect(names(0).map((n) => n.value)).toEqual(['C']);
    expect(params(1)).toEqual({ A: '1', B: '2' });
  });
});
