import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import RegistryEditor, { type RegistryValue } from './RegistryEditor';

describe('RegistryEditor error handling', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows a visible error and allows retry when registry values fail to load', async () => {
    const onGetValues = vi.fn().mockRejectedValue(new Error('Registry service unavailable'));
    const onGetKeys = vi.fn().mockResolvedValue([]);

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
        onGetKeys={vi.fn().mockResolvedValue([])}
        onGetValues={vi.fn().mockResolvedValue(values)}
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
    expect(await screen.findByText(/64 bits/, { selector: '[role="alert"]' })).toBeInTheDocument();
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
    expect(await screen.findByText(/32 bits/, { selector: '[role="alert"]' })).toBeInTheDocument();
    expect(onSetValue).not.toHaveBeenCalled();
  });

  it.each<[string, RegistryValue]>([
    ['a 64-bit number that lost digits', { name: 'V', type: 'REG_QWORD', data: '', dataText: null, exact: false }],
    ['a 64-bit number without its text', { name: 'V', type: 'REG_QWORD', data: 9007199254740992 }],
    ['a cut string', { name: 'V', type: 'REG_SZ', data: 'abc...', exact: false }],
    ['a type the editor does not know', { name: 'V', type: 'REG_TYPE_0' as RegistryValue['type'], data: '[]', exact: false }],
  ])('does not offer to edit %s, and says why', async (_label, value) => {
    await setup([value]);
    const edit = screen.getByRole('button', { name: /could not be read exactly/ });
    expect(edit).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(edit);
    fireEvent.doubleClick(screen.getByText('V'));
    expect(screen.queryByText('Edit Value')).not.toBeInTheDocument();
    expect(screen.getByText('Not read exactly')).toBeInTheDocument();
  });

  it('does not let an edit change the name, which would write a second value', async () => {
    await setup([qword('1')]);
    fireEvent.click(screen.getByTitle('Edit'));
    expect(screen.getByDisplayValue('Counter')).toBeDisabled();
  });

  it('sends no earlier value for a new one', async () => {
    const onSetValue = await setup([qword('1')]);
    fireEvent.click(screen.getByTitle('New Value'));
    fireEvent.change(screen.getByPlaceholderText('Enter value name'), { target: { value: 'Fresh' } });
    save();
    await waitFor(() => expect(onSetValue).toHaveBeenCalledWith('HKEY_LOCAL_MACHINE', '', 'Fresh', 'REG_SZ', '', undefined));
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
      path === 'A' ? slow.promise : path === 'B' ? [text('ofB', 'b')] : [text('ofRoot', 'r')]);
    render(<RegistryEditor deviceId="d" onGetKeys={vi.fn().mockResolvedValue(keys)} onGetValues={onGetValues} />);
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
    const onGetKeys = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue(keys);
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
    render(<RegistryEditor deviceId="d" onGetKeys={vi.fn().mockResolvedValue([])} onGetValues={vi.fn().mockResolvedValue([value])} onSetValue={onSetValue} />);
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
