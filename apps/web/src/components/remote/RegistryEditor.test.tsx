import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import RegistryEditor, { type RegistryValue } from './RegistryEditor';
import { ActionError } from '@/lib/runAction';
import { UnverifiedOperationError } from './fileOperations';
import { useAuthStore } from '@/stores/auth';

const listed = <T,>(items: T[], truncated = false) => ({ items, truncated });

describe('RegistryEditor error handling', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows a visible error and allows retry when registry values fail to load', async () => {
    const onGetValues = vi.fn().mockRejectedValue(new Error('Registry service unavailable'));
    const onGetKeys = vi.fn().mockResolvedValue(listed([]));

    render(
      <RegistryEditor
        deviceId="device-1"
        deviceName="WIN-DEV-01"
        onGetKeys={onGetKeys}
        onGetValues={onGetValues}
      />
    );

    await screen.findByText('Failed to load registry values: Registry service unavailable');

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(onGetValues).toHaveBeenCalledTimes(2);
    });
  });
});

const TWO_53_PLUS_1 = '9007199254740993';
const MAX_U64 = '18446744073709551615';

describe('RegistryEditor 64-bit numbers', () => {
  const setup = async (values: RegistryValue[]) => {
    const onSetValue = vi.fn().mockResolvedValue(undefined);
    render(
      <RegistryEditor
        deviceId="device-1"
        onGetKeys={vi.fn().mockResolvedValue(listed([]))}
        onGetValues={vi.fn().mockResolvedValue(listed(values))}
        onSetValue={onSetValue}
      />
    );
    await screen.findByText(values[0]!.name);
    return onSetValue;
  };
  // As the API answers: `data` is text above 2^53 and a number below it.
  const qword = (digits: string): RegistryValue => ({
    name: 'Counter',
    type: 'REG_QWORD',
    data: Number.isSafeInteger(Number(digits)) ? Number(digits) : digits,
    dataText: digits,
    exact: true,
  });
  const field = () => screen.getByTestId('registry-number-input') as HTMLInputElement;
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));

  it.each([
    [TWO_53_PLUS_1, '0x0020000000000001 (9007199254740993)', '20000000000001'],
    [MAX_U64, '0xFFFFFFFFFFFFFFFF (18446744073709551615)', 'ffffffffffffffff'],
    ['0', '0x0000000000000000 (0)', '0'],
  ])('shows and saves %s with every digit, in both bases', async (digits, shown, hex) => {
    const onSetValue = await setup([qword(digits)]);
    expect(screen.getByText(shown)).toBeInTheDocument();
    fireEvent.click(screen.getByTitle('Edit'));
    expect(field().value).toBe(hex);
    fireEvent.click(screen.getByLabelText('Decimal'));
    expect(field().value).toBe(digits);
    fireEvent.click(screen.getByLabelText('Hexadecimal'));
    expect(field().value).toBe(hex);
    save();
    await waitFor(() => expect(onSetValue).toHaveBeenCalledWith(
      'HKEY_LOCAL_MACHINE', '', 'Counter', 'REG_QWORD', digits, { type: 'REG_QWORD', data: digits },
    ));
  });

  it('takes hexadecimal input with and without 0x', async () => {
    const onSetValue = await setup([qword('0')]);
    fireEvent.click(screen.getByTitle('Edit'));
    fireEvent.change(field(), { target: { value: '0x20000000000001' } });
    save();
    await waitFor(() => expect(onSetValue.mock.calls[0]![4]).toBe(TWO_53_PLUS_1));
  });

  it.each(['10000000000000000', '12g', '', '-1', '1.5'])('does not save the hexadecimal input "%s"', async (typed) => {
    const onSetValue = await setup([qword('1')]);
    fireEvent.click(screen.getByTitle('Edit'));
    fireEvent.change(field(), { target: { value: typed } });
    save();
    expect(await screen.findByText(/64 bits/, { selector: '[role="alert"] *' })).toBeInTheDocument();
    expect(onSetValue).not.toHaveBeenCalled();
  });

  it('keeps what was typed when it is no number and the base is changed', async () => {
    await setup([qword('1')]);
    fireEvent.click(screen.getByTitle('Edit'));
    fireEvent.change(field(), { target: { value: '12g' } });
    fireEvent.click(screen.getByLabelText('Decimal'));
    expect(field().value).toBe('12g');
  });

  it('does not let a DWORD take more than 32 bits', async () => {
    const onSetValue = await setup([{ name: 'Flags', type: 'REG_DWORD', data: 1, exact: true }]);
    fireEvent.click(screen.getByTitle('Edit'));
    fireEvent.change(field(), { target: { value: '100000000' } });
    save();
    expect(await screen.findByText(/32 bits/, { selector: '[role="alert"] *' })).toBeInTheDocument();
    expect(onSetValue).not.toHaveBeenCalled();
  });

  it.each<[string, RegistryValue]>([
    ['a 64-bit number that lost digits', { name: 'V', type: 'REG_QWORD', data: '', dataText: null, exact: false }],
    ['a 64-bit number without its text', { name: 'V', type: 'REG_QWORD', data: 9007199254740992 }],
    ['a cut string', { name: 'V', type: 'REG_SZ', data: 'abc...', exact: false }],
    ['text whose stored bytes are more than the text', { name: 'V', type: 'REG_SZ', data: 'abc', exact: false }],
    ['a number whose stored bytes are more than the type has', { name: 'V', type: 'REG_DWORD', data: 1, exact: false }],
    ['a type the editor does not know', { name: 'V', type: 'REG_TYPE_0' as RegistryValue['type'], data: '[]', exact: false }],
  ])('does not offer to edit %s, and says why', async (_label, value) => {
    await setup([value]);
    const edit = screen.getByRole('button', { name: 'Edit: V', description: /could not be read exactly/ });
    expect(edit).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(edit);
    fireEvent.doubleClick(screen.getByText('V'));
    expect(screen.queryByText('Edit Value')).not.toBeInTheDocument();
    expect(screen.getByText('Not read exactly')).toBeInTheDocument();
  });

  it('does not let an edit change the name, which would write a second value', async () => {
    await setup([qword('1')]);
    fireEvent.click(screen.getByTitle('Edit'));
    expect(screen.getByLabelText('Value Name')).toHaveValue('Counter');
    expect(screen.getByLabelText('Value Name')).toHaveAttribute('readonly');
  });

  it('sends no earlier value for a new one', async () => {
    const onSetValue = await setup([qword('1')]);
    fireEvent.click(screen.getByTitle('New Value'));
    fireEvent.change(screen.getByPlaceholderText('Enter value name'), { target: { value: 'Fresh' } });
    save();
    await waitFor(() => expect(onSetValue).toHaveBeenCalledWith('HKEY_LOCAL_MACHINE', '', 'Fresh', 'REG_SZ', '', null));
  });

  it.each(['1g', 'ABC'])('does not turn the bytes "%s" into other bytes', async (typed) => {
    const onSetValue = await setup([{ name: 'Bin', type: 'REG_BINARY', data: [1, 2] as unknown as Uint8Array, exact: true }]);
    fireEvent.click(screen.getByTitle('Edit'));
    fireEvent.change(screen.getByDisplayValue('01 02'), { target: { value: typed } });
    save();
    expect(await screen.findByText('Invalid value format')).toBeInTheDocument();
    expect(onSetValue).not.toHaveBeenCalled();
  });
});

describe('RegistryEditor keeps each key to its own values', () => {
  const text = (name: string, data: string): RegistryValue => ({ name, type: 'REG_SZ', data, exact: true });
  const keys = [{ name: 'A', path: 'A', hasChildren: false }, { name: 'B', path: 'B', hasChildren: false }];

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a slow answer for the key before does not replace the values of the open one', async () => {
    const slow = Promise.withResolvers<RegistryValue[]>();
    const onGetValues = vi.fn(async (_hive: string, path: string) =>
      listed(path === 'A' ? await slow.promise : path === 'B' ? [text('ofB', 'b')] : [text('ofRoot', 'r')]));
    render(<RegistryEditor deviceId="d" onGetKeys={vi.fn().mockResolvedValue(listed(keys))} onGetValues={onGetValues} />);
    await screen.findByText('ofRoot');
    fireEvent.click(screen.getAllByRole('button').find((b) => b.className.includes('h-4 w-4'))!);
    fireEvent.click(await screen.findByText('A'));
    fireEvent.click(screen.getByText('B'));
    await screen.findByText('ofB');
    slow.resolve([text('ofA', 'a')]);
    await new Promise((done) => setTimeout(done, 0));
    expect(screen.queryByText('ofA')).toBeNull();
    expect(screen.getByText('ofB')).toBeInTheDocument();
  });

  it('a failed read is not "No Values", and a failed key list does not open as an empty folder', async () => {
    const onGetKeys = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue(listed(keys));
    render(<RegistryEditor deviceId="d" onGetKeys={onGetKeys} onGetValues={vi.fn().mockRejectedValue(new Error('no answer'))} />);
    await screen.findByText('Failed to load registry values: no answer');
    expect(screen.queryByText('No Values')).toBeNull();

    const open = () => fireEvent.click(screen.getAllByRole('button').find((b) => b.className.includes('h-4 w-4'))!);
    open();
    await screen.findByText('Failed to load registry keys: busy');
    // Still closed: the next click asks again instead of closing it.
    await waitFor(() => { open(); expect(onGetKeys).toHaveBeenCalledTimes(2); });
    expect(await screen.findByText('A')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Failed to load registry keys: busy')).toBeNull());
  });

  const edit = async (value: RegistryValue) => {
    const onSetValue = vi.fn().mockResolvedValue(undefined);
    render(<RegistryEditor deviceId="d" onGetKeys={vi.fn().mockResolvedValue(listed([]))} onGetValues={vi.fn().mockResolvedValue(listed([value]))} onSetValue={onSetValue} />);
    fireEvent.doubleClick(await screen.findByText(value.name));
    return onSetValue;
  };

  it.each([
    ['\r\n', 'one\r\ntwo'],
    ['\n', 'one\ntwo'],
    ['\r', 'one\rtwo'],
  ])('keeps the line breaks (%j) of a text that is edited', async (eol, data) => {
    const onSetValue = await edit(text('Notice', data));
    const field = screen.getByTestId('registry-string-input') as HTMLTextAreaElement;
    expect(field.value).toBe('one\ntwo');
    fireEvent.change(field, { target: { value: 'one!\ntwo' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSetValue).toHaveBeenCalled());
    expect(onSetValue.mock.calls[0]![4]).toBe(`one!${eol}two`);
    expect(onSetValue.mock.calls[0]![5]).toEqual({ type: 'REG_SZ', data });
  });

  it.each<RegistryValue>([
    text('Mixed', 'one\r\ntwo\nthree'),
    { name: 'Lines', type: 'REG_MULTI_SZ', data: ['one\ntwo', 'three'], exact: true },
    { name: 'Gap', type: 'REG_MULTI_SZ', data: ['one', '', 'two'], exact: true },
  ])('does not edit a value the dialog cannot hold ($name)', async (value) => {
    await edit(value);
    expect(screen.queryByText('Edit Value')).toBeNull();
    expect(screen.getByTitle(/line breaks or empty lines/)).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('RegistryEditor changes', () => {
  const text = (name: string, data: string): RegistryValue => ({ name, type: 'REG_SZ', data, exact: true });
  const A = { name: 'A', path: 'A', hasChildren: false };
  const B = { name: 'B', path: 'B', hasChildren: false };
  const expand = () => fireEvent.click(screen.getAllByRole('button').find((b) => b.className.includes('h-4 w-4'))!);
  const button = (name: string) => screen.getByRole('button', { name });
  type Props = React.ComponentProps<typeof RegistryEditor>;

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Keys A and B below the hive; each key holds the value `of<key>`. */
  const setup = (props: Partial<Props> = {}) => {
    const onGetValues = vi.fn(async (_hive: string, path: string) => listed([text(`of${path || 'Root'}`, `data of ${path}`)]));
    const onGetKeys = vi.fn(async () => listed([A, B]));
    render(<RegistryEditor deviceId="d" onGetKeys={onGetKeys} onGetValues={onGetValues} {...props} />);
    return { onGetValues, onGetKeys };
  };
  const openA = async () => {
    await screen.findByText('ofRoot');
    expand();
    fireEvent.click(await screen.findByText('A'));
    await screen.findByText('ofA');
  };

  it.each(['resolve', 'unverified'] as const)('a write in A that ends (%s) after B was opened leaves the values of B', async (end) => {
    const write = Promise.withResolvers<void>();
    const onDeleteValue = vi.fn().mockResolvedValue(undefined);
    setup({ onSetValue: vi.fn(() => write.promise), onDeleteValue });
    await openA();
    fireEvent.doubleClick(screen.getByText('ofA'));
    fireEvent.click(button('Save'));
    fireEvent.click(screen.getByText('B'));
    await screen.findByText('ofB');
    if (end === 'resolve') write.resolve(); else write.reject(new UnverifiedOperationError('may have been made'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.queryByText('ofA')).toBeNull();
    expect(screen.queryByTestId('registry-action-error')).toBeNull();
    fireEvent.click(screen.getByTitle('Delete'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' }).at(-1)!);
    await waitFor(() => expect(onDeleteValue).toHaveBeenCalledWith('HKEY_LOCAL_MACHINE', 'B', 'ofB', { type: 'REG_SZ', data: 'data of B', exact: true }));
  });

  it('closes a dialog that was opened in another key', async () => {
    const onSetValue = vi.fn();
    setup({ onSetValue });
    await openA();
    fireEvent.doubleClick(screen.getByText('ofA'));
    fireEvent.click(screen.getByText('B'));
    await screen.findByText('ofB');
    expect(screen.queryByText('Edit Value')).toBeNull();
  });

  it('locks the dialog while a write runs, so that it is sent once', async () => {
    const write = Promise.withResolvers<void>();
    const onSetValue = vi.fn(() => write.promise);
    setup({ onSetValue });
    fireEvent.doubleClick(await screen.findByText('ofRoot'));
    const save = button('Save');
    fireEvent.click(save);
    fireEvent.click(save);
    expect(save).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(button('Cancel'));
    expect(screen.getByText('Edit Value')).toBeInTheDocument();
    expect(onSetValue).toHaveBeenCalledTimes(1);
    write.resolve();
    await waitFor(() => expect(screen.queryByText('Edit Value')).toBeNull());
  });

  it('sends one write at a time, also for two clicks before the page is drawn again', async () => {
    const write = Promise.withResolvers<void>();
    const onSetValue = vi.fn(() => write.promise);
    setup({ onSetValue });
    fireEvent.doubleClick(await screen.findByText('ofRoot'));
    const save = button('Save');
    // In one step: at the second click the button is not yet locked.
    act(() => { save.click(); save.click(); });
    expect(onSetValue).toHaveBeenCalledTimes(1);
    write.resolve();
    await waitFor(() => expect(screen.queryByText('Edit Value')).toBeNull());
  });

  it('refuses a new value whose name the key has already, whatever its case', async () => {
    const onSetValue = vi.fn();
    setup({ onSetValue });
    await screen.findByText('ofRoot');
    fireEvent.click(screen.getByTitle('New Value'));
    fireEvent.change(screen.getByPlaceholderText('Enter value name'), { target: { value: 'OFROOT' } });
    fireEvent.click(button('Save'));
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent('already has a value named "OFROOT"');
    expect(onSetValue).not.toHaveBeenCalled();
  });

  it('reads the key again when the device held something else', async () => {
    const { onGetValues } = setup({ onSetValue: vi.fn().mockRejectedValue(new ActionError('It has changed.', 409, 'registry_value_changed')) });
    fireEvent.doubleClick(await screen.findByText('ofRoot'));
    const before = onGetValues.mock.calls.length;
    fireEvent.click(button('Save'));
    expect(await screen.findByTestId('registry-action-error')).toHaveTextContent(/^It has changed\.$/);
    expect(onGetValues.mock.calls.length).toBe(before + 1);
    expect(screen.queryByText('Edit Value')).toBeNull();
  });

  it('keeps the dialog, and reads nothing, when a write failed for another reason', async () => {
    const { onGetValues } = setup({ onSetValue: vi.fn().mockRejectedValue(new ActionError('The device is offline.', 409, 'DEVICE_OFFLINE')) });
    fireEvent.doubleClick(await screen.findByText('ofRoot'));
    const before = onGetValues.mock.calls.length;
    fireEvent.click(button('Save'));
    expect(await screen.findByTestId('registry-action-error')).toHaveTextContent('The device is offline.');
    expect(onGetValues.mock.calls.length).toBe(before);
    expect(button('Save')).not.toHaveAttribute('aria-disabled');
  });

  it.each([
    ['confirmed', () => Promise.resolve()],
    ['not confirmed', () => Promise.reject(new UnverifiedOperationError('may have been made'))],
  ])('really asks for the keys again after a creation that was %s', async (_label, outcome) => {
    const { onGetKeys } = setup({ onCreateKey: vi.fn(outcome) });
    await screen.findByText('ofRoot');
    expand();
    await screen.findByText('A');
    onGetKeys.mockResolvedValue(listed([A, B, { name: 'Fresh', path: 'Fresh', hasChildren: false }]));
    fireEvent.click(screen.getByTitle('New Key'));
    fireEvent.change(screen.getByPlaceholderText('Enter key name'), { target: { value: 'Fresh' } });
    fireEvent.click(button('Create'));
    expect(await screen.findByText('Fresh')).toBeInTheDocument();
    expect(onGetKeys).toHaveBeenCalledTimes(2);
  });

  it('reads the keys again after a key was deleted', async () => {
    const { onGetKeys } = setup({ onDeleteKey: vi.fn().mockResolvedValue(undefined) });
    await openA();
    onGetKeys.mockResolvedValue(listed([B]));
    fireEvent.click(screen.getByTitle('Delete Key'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' }).at(-1)!);
    await waitFor(() => expect(screen.queryByText('A')).toBeNull());
    expect(screen.getByText('B')).toBeInTheDocument();
    expect(await screen.findByText('ofRoot')).toBeInTheDocument();
  });

  it.each([
    ['with a report that it is whole', true, true],
    ['with a report that it is not', false, false],
    ['without a report', undefined, false],
  ])('offers a list for editing only %s', async (_label, exact, offered) => {
    const list: RegistryValue = { name: 'Pending', type: 'REG_MULTI_SZ', data: ['a', 'b'], exact };
    setup({ onGetValues: vi.fn().mockResolvedValue(listed([list])) });
    fireEvent.doubleClick(await screen.findByText('Pending'));
    expect(screen.queryByText('Edit Value') !== null).toBe(offered);
    if (!offered) expect(screen.getByRole('button', { name: 'Edit: Pending', description: /did not confirm that it can read every entry/ })).toHaveAttribute('aria-disabled', 'true');
  });

  it.each([
    ['a\n\nb', null],
    ['a\n b', null],
    [' ', null],
    ['a\nb\n', ['a', 'b']],
    ['', []],
  ])('takes the list text %j as %j', async (typed, entries) => {
    const onSetValue = vi.fn().mockResolvedValue(undefined);
    const list: RegistryValue = { name: 'L', type: 'REG_MULTI_SZ', data: ['x'], exact: true };
    setup({ onSetValue, onGetValues: vi.fn().mockResolvedValue(listed([list])) });
    fireEvent.doubleClick(await screen.findByText('L'));
    fireEvent.change(screen.getByDisplayValue('x'), { target: { value: typed } });
    fireEvent.click(button('Save'));
    if (entries) await waitFor(() => expect(onSetValue.mock.calls[0]![4]).toEqual(entries));
    else {
      expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent('one entry per line');
      expect(onSetValue).not.toHaveBeenCalled();
    }
  });

  it('says when the device listed only a part', async () => {
    setup({
      onGetKeys: vi.fn().mockResolvedValue(listed([A], true)),
      onGetValues: vi.fn().mockResolvedValue(listed([text('V', 'v')], true)),
    });
    expect(await screen.findByTestId('registry-values-truncated')).toHaveTextContent('1');
    expand();
    expect(await screen.findByTestId('registry-keys-truncated')).toHaveTextContent('1');
  });
});

describe('RegistryEditor and the permission to run scripts', () => {
  const REASON = /needs the permission to run scripts \(scripts\.execute\)/;
  const signedInWith = (...grants: Array<[string, string]>) => useAuthStore.setState({
    user: { permissions: grants.map(([resource, action]) => ({ resource, action })) } as never,
  });

  afterEach(() => {
    useAuthStore.setState({ user: null });
  });

  /** Opens key A, which holds one value. */
  const setup = async () => {
    const writes = { onSetValue: vi.fn(), onDeleteValue: vi.fn(), onCreateKey: vi.fn(), onDeleteKey: vi.fn() };
    render(
      <RegistryEditor
        deviceId="d"
        initialPath={'HKLM\\A'}
        onGetKeys={vi.fn().mockResolvedValue(listed([]))}
        onGetValues={vi.fn().mockResolvedValue(listed([{ name: 'Theme', type: 'REG_SZ', data: 'dark', exact: true }]))}
        {...writes}
      />,
    );
    await screen.findByText('Theme');
    return writes;
  };
  const WRITE_CONTROLS = ['registry-new-value', 'registry-new-key', 'registry-delete-key', 'registry-edit-value', 'registry-delete-value'];

  // The buttons that show only an icon are named by what they do, not by the reason.
  const NAMES = ['Value', 'Key', 'Delete Key', 'Edit: Theme', 'Delete: Theme'];

  it('shows keys and values and says why nothing can be changed without it', async () => {
    signedInWith(['devices', 'read'], ['devices', 'execute']);
    const writes = await setup();

    expect(screen.getByText('dark')).toBeInTheDocument();
    expect(screen.getByTestId('registry-read-only')).toHaveTextContent(REASON);
    for (const id of WRITE_CONTROLS) {
      const control = screen.getByTestId(id);
      expect(control).toHaveAttribute('aria-disabled', 'true');
      expect(control).toHaveAttribute('title', expect.stringMatching(REASON));
      expect(control).toHaveAccessibleDescription(REASON);
      fireEvent.click(control);
    }
    expect(WRITE_CONTROLS.map((id) => screen.getByTestId(id)).map((el) => el.getAttribute('aria-label') ?? el.textContent))
      .toEqual(NAMES);
    fireEvent.doubleClick(screen.getByText('Theme'));

    for (const dialog of ['Edit Value', 'New Value', 'New Key', 'Delete Key', 'Delete Value']) {
      expect(screen.queryByRole('heading', { name: dialog })).not.toBeInTheDocument();
    }
    for (const write of Object.values(writes)) expect(write).not.toHaveBeenCalled();
  });

  it('does not say that the registry can be viewed without devices:execute, which reading it needs', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    signedInWith(['devices', 'read']);
    render(<RegistryEditor deviceId="d" initialPath={'HKLM\\A'} onGetValues={vi.fn().mockRejectedValue(new Error('Permission denied'))} />);

    expect(await screen.findByText(/Permission denied/)).toBeInTheDocument();
    expect(screen.queryByTestId('registry-read-only')).not.toBeInTheDocument();
    expect(screen.getByTestId('registry-new-key')).toHaveAttribute('aria-disabled', 'true');
  });

  it.each<[string, () => void]>([
    ['with it', () => signedInWith(['devices', 'execute'], ['scripts', 'execute'])],
    ['with every permission', () => signedInWith(['*', '*'])],
    ['while the permissions are not known', () => useAuthStore.setState({ user: null })],
  ])('offers every change %s', async (_label, signIn) => {
    signIn();
    await setup();

    expect(screen.queryByTestId('registry-read-only')).not.toBeInTheDocument();
    for (const id of WRITE_CONTROLS) expect(screen.getByTestId(id)).not.toHaveAttribute('aria-disabled');
    fireEvent.click(screen.getByTestId('registry-edit-value'));
    expect(screen.getByRole('heading', { name: 'Edit Value' })).toBeInTheDocument();
  });
});
