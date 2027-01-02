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

function setup(actions: FlowFormAction[], own?: ScriptParameter[], readOnly = false) {
  const seen = { actions, held: false };
  const onHeld = vi.fn((held: boolean) => { seen.held = held; });
  let choose: (next: FlowFormAction[]) => void = () => {};
  let load: (next: ScriptParameter[]) => void = () => {};
  function Host() {
    const [value, setValue] = useState(actions);
    const [typed, setTyped] = useState<readonly TypedNames[]>([]);
    const [read, setRead] = useState(own);
    seen.actions = value;
    load = setRead;
    choose = setValue;
    return (
      <ActionsSection
        actions={value}
        onChange={setValue}
        scripts={[{ id: SCRIPT, name: 'Cleanup', parameters: read }, { id: OTHER, name: 'Other', parameters: [{ name: 'B', type: 'string' }] }]}
        scriptsLoaded={read !== undefined}
        readOnly={readOnly}
        channels={[]}
        typedNames={typed}
        onTypedNamesChange={setTyped}
        onNamesHeldChange={onHeld}
      />
    );
  }
  render(<Host />);
  return { load: (next: ScriptParameter[]) => act(() => load(next)), choose: (next: FlowFormAction[]) => act(() => choose(next)), params: (i = 0) => (seen.actions[i] as { parameters?: Params }).parameters, seen };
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
    const { params, choose } = setup([action({ days: '7', legacy: 'x' })], OWN);
    expect(names().map((n) => n.value)).toEqual(['legacy']);
    expect(box().getByText("Not one of the script's own parameters.")).toBeInTheDocument();
    type(box().getByLabelText(/^folder/), 'C:\\temp');
    expect(params()).toEqual({ days: '7', legacy: 'x', folder: 'C:\\temp' });
    choose([action(params(), OTHER)]);
    expect(names().map((n) => n.value)).toEqual(['days', 'legacy', 'folder']);
    expect(box().getAllByText("Not one of the script's own parameters.")).toHaveLength(3);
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

  it('a refused name is forgotten once its row is a field of the script, and does not come back', () => {
    const { params, seen, choose } = setup([action({ A: '1', B: '2' })], OWN);
    type(names()[1]!, 'A');
    choose([action({ A: '1', B: '2' }, OTHER)]);
    choose([action({ A: '1', B: '2' })]);
    expect(names().map((n) => n.value)).toEqual(['A', 'B']);
    expect(seen.held).toBe(false);
    expect(params()).toEqual({ A: '1', B: '2' });
  });

  it('two names that are one on the device are refused, in a row and against the script', () => {
    const { params, seen } = setup([action({ 'log-level': '1', x: '2', y: '3' })], [{ name: 'dry_run', type: 'string' }]);
    type(names()[1]!, 'LOG_level');
    expect(names()[1]).toBeInvalid();
    expect(names()[1]).toHaveAccessibleDescription(/On the device this is the same name as log-level\./);
    expect(seen.held).toBe(true);
    type(names()[1]!, 'x');
    expect(seen.held).toBe(false);
    type(names()[2]!, 'dry-run');
    expect(names()[2]).toHaveAccessibleDescription(/the same name as dry_run\./);
    expect(params()).toEqual({ 'log-level': '1', x: '2', y: '3' });
  });

  it('two such names that already stand in the flow are marked, and do not hold Save or another name', () => {
    const { params, seen } = setup([action({ 'log-level': '1', log_level: '2', x: '3' })]);
    expect(names()[0]).toBeInvalid();
    expect(names()[1]).toBeInvalid();
    expect(names()[2]).toBeValid();
    expect(seen.held).toBe(false);
    type(names()[2]!, 'z');
    expect(params()).toEqual({ 'log-level': '1', log_level: '2', z: '3' });
  });

  it('Add takes a name that is free on the device as well', () => {
    const { params } = setup([action({ param1: 'keep' })]);
    fireEvent.click(box().getByRole('button', { name: 'Add a parameter' }));
    expect(params()).toEqual({ param1: 'keep', PARAM2: '' });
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

describe('typing while the scripts are still read', () => {
  const values = () => box().getAllByRole('textbox', { name: 'Parameter value' }) as HTMLInputElement[];

  it('goes on in the same parameter when it becomes a field of the script, with the cursor where it was', () => {
    const { params, load } = setup([action({ folder: 'C:', legacy: 'x' })]);
    values()[0]!.focus();
    values()[0]!.setSelectionRange(1, 1);
    load(OWN);
    const field = box().getByLabelText(/^folder/) as HTMLInputElement;
    expect(field).toHaveFocus();
    expect(field.selectionStart).toBe(1);
    expect(names().map((n) => n.value)).toEqual(['legacy']);
    type(document.activeElement as HTMLElement, 'C:\\');
    expect(params()).toEqual({ folder: 'C:\\', legacy: 'x' });
  });

  it('a row that stays keeps its own field when the one before it goes', () => {
    const { load } = setup([action({ folder: 'C:', legacy: 'x' })]);
    const legacy = names()[1]!;
    legacy.focus();
    load(OWN);
    expect(names()[0]).toBe(legacy);
    expect(legacy).toHaveFocus();
  });

  it('a name being typed does not go on in another row', () => {
    const { load } = setup([action({ folder: 'C:', legacy: 'x' })]);
    names()[0]!.focus();
    load(OWN);
    expect(names()[0]).not.toHaveFocus();
    expect(box().getByLabelText(/^folder/)).not.toHaveFocus();
  });

  it('a row keeps its field when its name changes', () => {
    setup([action({ A: '1', B: '2' })]);
    const [first, second] = names();
    type(first!, 'AB');
    expect(names()[0]).toBe(first);
    expect(names()[1]).toBe(second);
  });

  it('a row keeps its field when it takes the name that another row gives up', () => {
    const { params } = setup([action({ A: '1', B: '2' })]);
    const [first, second] = names();
    type(second!, 'A');
    type(first!, 'C');
    expect(params()).toEqual({ C: '1', A: '2' });
    expect(names()[0]).toBe(first);
    expect(names()[1]).toBe(second);
  });

  it('a row keeps its field when the row whose name it waits for is removed', () => {
    const { params } = setup([action({ A: '1', B: '2' })]);
    const second = names()[1]!;
    type(second, 'A');
    fireEvent.click(box().getAllByRole('button', { name: 'Remove: A' })[0]!);
    expect(params()).toEqual({ A: '2' });
    expect(names()[0]).toBe(second);
  });
});

describe('a parameter filled from a stored secret', () => {
  const SECRET: ScriptParameter[] = [{ name: 'token', type: 'string', source: 'tenantSecret', variableKey: 'api_token' }];

  it('says that the flow holds a value, not which one, and can be cleared of it', () => {
    const { params } = setup([action({ token: 'hunter2', days: '1' })], SECRET);
    const row = within(box().getByTestId('flow-form-action-0-parameter-token'));
    expect(row.getByText(/api_token/)).toBeInTheDocument();
    expect(row.getByText('This flow also holds a value of its own. It is not shown here and not used.')).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain('hunter2');
    fireEvent.click(row.getByRole('button', { name: 'Remove: token' }));
    expect(params()).toEqual({ days: '1' });
    expect(row.queryByText(/value of its own/)).toBeNull();
  });

  it('does not show the value in a flow that is only read either', () => {
    setup([action({ token: 'hunter2' })], SECRET, true);
    expect(box().getByText(/holds a value of its own/)).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain('hunter2');
    expect(box().getByRole('button', { name: 'Remove: token' })).toBeDisabled();
  });
});
