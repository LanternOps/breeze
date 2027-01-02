import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FileField, FILE_FIELD_MAX_BYTES } from './FileField';
import { chooseFileByKeyboard, csvFile, loadHiddenClass } from './fileFieldTestKit';

const PROMPT = 'Drop a CSV file here or click to browse';
const onText = vi.fn();

function Page({ disabled = false }: { disabled?: boolean }) {
  const [name, setName] = useState<string | null>(null);
  return (
    <FileField
      prompt={PROMPT}
      hint="Columns: name"
      fileName={name}
      onText={(text, file) => { onText(text); setName(file.name); }}
      disabled={disabled}
      testIdPrefix="x"
    />
  );
}

const input = () => screen.getByLabelText(PROMPT) as HTMLInputElement;
const area = () => screen.getByTestId('x-dropzone');
const drop = (...files: File[]) => fireEvent.drop(area(), { dataTransfer: { files } });

let unload: () => void;
beforeEach(() => { onText.mockReset(); unload = loadHiddenClass(); });
afterEach(() => unload());

describe('FileField', () => {
  it('is reached with Tab, named by its prompt, and takes the chosen file', async () => {
    render(<Page />);
    await chooseFileByKeyboard('x-file-input', csvFile('a,b', 'one.csv'));
    await waitFor(() => expect(onText).toHaveBeenCalledWith('a,b'));
    expect(input()).toBe(screen.getByTestId('x-file-input'));
    expect(area().className).toContain('focus-within:ring-2');
  });

  it('opens the picker from the whole area, which is the label of the input', async () => {
    render(<Page />);
    expect([...input().labels!]).toEqual([area()]);
    const clicked = vi.fn();
    input().addEventListener('click', clicked);
    await userEvent.click(screen.getByText('Columns: name'));
    expect(clicked).toHaveBeenCalledTimes(1);
  });

  it('shows the name of the chosen file and reads it out, also with the input', async () => {
    render(<Page />);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    drop(csvFile('a', 'customers.csv'));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Chosen file: customers.csv'));
    expect(input()).toHaveAccessibleName(PROMPT);
    expect(input()).toHaveAccessibleDescription('Columns: name Chosen file: customers.csv');
  });

  it('takes a dropped CSV whatever media type and case the system gives it', async () => {
    render(<Page />);
    drop(csvFile('a', 'EXPORT.CSV', 'application/vnd.ms-excel'));
    await waitFor(() => expect(onText).toHaveBeenCalledWith('a'));
  });

  it('refuses a wrong type beside the field and keeps the file in use', async () => {
    render(<Page />);
    drop(csvFile('a', 'good.csv'));
    await waitFor(() => expect(onText).toHaveBeenCalledTimes(1));
    drop(csvFile('PK', 'book.xlsx', 'application/octet-stream'));
    expect(await screen.findByRole('alert')).toHaveTextContent('book.xlsx cannot be used here. Choose a file of this type: .csv');
    expect(input()).toBeInvalid();
    expect(input()).toHaveAccessibleDescription(expect.stringContaining('book.xlsx cannot be used'));
    expect(screen.getByRole('status')).toHaveTextContent('good.csv');
    expect(onText).toHaveBeenCalledTimes(1);

    drop(csvFile('b', 'next.csv'));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('next.csv'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('refuses a file that is too large, with the limit', async () => {
    render(<Page />);
    const big = csvFile('a', 'huge.csv');
    Object.defineProperty(big, 'size', { value: FILE_FIELD_MAX_BYTES + 1 });
    drop(big);
    expect(await screen.findByRole('alert')).toHaveTextContent('huge.csv is larger than 10.0 MB. Choose a smaller file.');
    expect(onText).not.toHaveBeenCalled();
  });

  it('says so when the file cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    render(<Page />);
    const gone = new File(['x'], 'gone.csv');
    Object.defineProperty(gone, 'text', { value: () => Promise.reject(new Error('NotReadableError')) });
    drop(gone);
    expect(await screen.findByRole('alert')).toHaveTextContent('gone.csv could not be read. Choose it again.');
    expect(onText).not.toHaveBeenCalled();
  });

  it('keeps the newer file when an older one is read more slowly', async () => {
    render(<Page />);
    let finish!: (text: string) => void;
    const slow = new File(['old'], 'old.csv');
    Object.defineProperty(slow, 'text', { value: () => new Promise<string>((resolve) => { finish = resolve; }) });
    drop(slow);
    drop(csvFile('new', 'new.csv'));
    await waitFor(() => expect(onText).toHaveBeenCalledWith('new'));
    await act(async () => finish('old'));
    expect(onText).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('new.csv');
  });

  it('takes the same file a second time', async () => {
    render(<Page />);
    const user = userEvent.setup();
    const file = csvFile('a', 'same.csv');
    await user.upload(input(), file);
    await user.upload(input(), file);
    await waitFor(() => expect(onText).toHaveBeenCalledTimes(2));
  });

  it('while disabled takes no drop, and the browser does not open the file instead', () => {
    render(<Page disabled />);
    expect(input()).toBeDisabled();
    const event = createEvent.drop(area(), { dataTransfer: { files: [csvFile('a')] } });
    fireEvent(area(), event);
    expect(event.defaultPrevented).toBe(true);
    expect(onText).not.toHaveBeenCalled();
  });
});
