import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const fetchWithAuthMock = vi.fn();
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuthMock(...a),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: { user: object }) => unknown) => selector({ user: {} }),
}));
const owner = vi.hoisted(() => ({ isPartnerScope: false }));
vi.mock('../../hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({ isPartnerScope: owner.isPartnerScope, defaultOwnerScope: 'organization' }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import CustomFieldDefinitionImportStep from './CustomFieldDefinitionImportStep';

const json = (body: unknown) =>
  Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }));

// Row 2 cannot be imported: it lies between two that can.
const ANNOTATIONS = ['create', 'already-exists', 'type-conflict', 'create', 'create'];

async function openPreview(annotations = ANNOTATIONS) {
  const csv = `UDF Slot\n${annotations.map((_, i) => `udf${i}`).join('\n')}\n`;
  const file = new File([csv], 'fields.csv', { type: 'text/csv' });
  Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
  fireEvent.change(screen.getByTestId('cf-def-file-input'), { target: { files: [file] } });
  fireEvent.click(await screen.findByTestId('cf-def-preview'));
  await screen.findByTestId('cf-def-row-0');
}

const box = (index: number) => within(screen.getByTestId(`cf-def-row-${index}`)).getByRole('checkbox');

function importedKeys(): string[][] {
  return fetchWithAuthMock.mock.calls
    .filter(([url]) => url === '/custom-fields/import')
    .map(([, init]) => (JSON.parse((init as { body: string }).body) as { rows: Array<{ fieldKey: string }> }).rows.map((r) => r.fieldKey));
}

async function pressImport() {
  const before = importedKeys().length;
  fireEvent.click(screen.getByTestId('cf-def-commit'));
  await waitFor(() => expect(importedKeys()).toHaveLength(before + 1));
  return importedKeys().at(-1);
}

const onBusyChange = vi.fn();
let view: ReturnType<typeof render>;

beforeEach(() => {
  owner.isPartnerScope = false;
  onBusyChange.mockClear();
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockImplementation((url: string, init: { body: string }) => {
    if (url === '/custom-fields/import/preview') {
      const { rows } = JSON.parse(init.body) as { rows: Array<{ fieldKey: string; name: string }> };
      return json({
        rows: rows.map((r, index) => ({
          index, fieldKey: r.fieldKey, name: r.name, type: 'text', ownerScope: 'organization', organizationId: 'org-1',
          annotation: ANNOTATIONS[index], existingId: null, existingType: null,
        })),
      });
    }
    return json({ created: [], skipped: [], errors: [] });
  });
  view = render(<CustomFieldDefinitionImportStep source="csv" organizationId="org-1" onBusyChange={onBusyChange} />);
});

describe('definitions that are imported', () => {
  it('sends every field that can be imported when nothing was changed', async () => {
    await openPreview();
    expect(await pressImport()).toEqual(['udf0', 'udf1', 'udf3', 'udf4']);
  });

  it('leaves out a field whose tick was taken away, and sends it when it is ticked again', async () => {
    await openPreview();
    fireEvent.click(box(1));
    expect(await pressImport()).toEqual(['udf0', 'udf3', 'udf4']);
    await waitFor(() => expect(screen.getByTestId('cf-def-commit')).toBeEnabled());
    fireEvent.click(box(1));
    expect(await pressImport()).toEqual(['udf0', 'udf1', 'udf3', 'udf4']);
  });

  it('sends the one field that is still ticked', async () => {
    await openPreview();
    for (const index of [0, 1, 3]) fireEvent.click(box(index));
    expect(await pressImport()).toEqual(['udf4']);
  });

  it('keeps no tick of an earlier file', async () => {
    await openPreview();
    await openPreview(['create']);
    expect(await pressImport()).toEqual(['udf0']);
  });
});

describe('one tick for all fields', () => {
  it('is ticked, mixed or empty like the fields, and never ticks one that cannot be imported', async () => {
    await openPreview();
    const all = screen.getByTestId('cf-def-select-all') as HTMLInputElement;
    expect(all).toBeChecked();
    fireEvent.click(box(0));
    expect(all.indeterminate).toBe(true);
    fireEvent.click(all);
    expect(all).toBeChecked();
    expect(box(2)).not.toBeChecked();
    fireEvent.click(all);
    expect(all).not.toBeChecked();
    expect(all.indeterminate).toBe(false);
    expect(screen.getByTestId('cf-def-commit')).toBeDisabled();
  });

  it('takes the ticks of a range away with Shift', async () => {
    await openPreview();
    fireEvent.click(box(0));
    fireEvent.click(box(3), { shiftKey: true });
    expect(await pressImport()).toEqual(['udf4']);
  });

  it('names the field of each tick', async () => {
    await openPreview();
    expect(box(3)).toHaveAccessibleName('Select udf3');
  });
});

const formerAnswers = () => fetchWithAuthMock.getMockImplementation()!;

it('while an import is written it says so, and offers no other file', async () => {
  await openPreview();
  const former = formerAnswers();
  fetchWithAuthMock.mockImplementation((url: string, init: { body: string }) =>
    (url === '/custom-fields/import' ? new Promise<Response>(() => {}) : former(url, init)));
  await pressImport();
  expect(onBusyChange).toHaveBeenLastCalledWith(true);
  expect(screen.getByTestId('cf-def-file-input')).toBeDisabled();
  view.unmount();
  expect(onBusyChange).toHaveBeenLastCalledWith(false);
});

it('drops the preview of a file that was replaced meanwhile', async () => {
  const former = formerAnswers();
  let answer!: () => void;
  const held = new Promise<void>((done) => { answer = done; });
  fetchWithAuthMock.mockImplementation(async (url: string, init: { body: string }) => {
    if (url === '/custom-fields/import/preview') await held;
    return former(url, init) as Promise<Response>;
  });
  const load = (name: string, csv: string) => {
    const file = new File([csv], name, { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
    fireEvent.change(screen.getByTestId('cf-def-file-input'), { target: { files: [file] } });
  };
  load('a.csv', 'UDF Slot\nudf0\n');
  fireEvent.click(await screen.findByTestId('cf-def-preview'));
  load('b.csv', 'UDF Slot\nudf9\n');
  await screen.findByText('b.csv');
  await act(async () => { answer(); await held; await new Promise((r) => setTimeout(r, 20)); });
  expect(screen.queryByTestId('cf-def-row-0')).toBeNull();
  expect(screen.getByTestId('cf-def-preview')).toBeEnabled();
});

describe('a change of what is imported, or for whom', () => {
  const step = (source: 'csv' | 'ninjaone', organizationId: string) =>
    <CustomFieldDefinitionImportStep source={source} organizationId={organizationId} onBusyChange={onBusyChange} />;
  const changes: Array<[string, () => void]> = [
    ['the owner', () => fireEvent.click(screen.getByTestId('cf-def-owner-partner'))],
    ['the organization', () => view.rerender(step('csv', 'org-2'))],
    ['the source', () => view.rerender(step('ninjaone', 'org-1'))],
  ];
  const startAsPartner = () => {
    view.unmount();
    owner.isPartnerScope = true;
    view = render(step('csv', 'org-1'));
  };

  it.each(changes)('%s: the preview and its ticks are gone', async (_what, change) => {
    startAsPartner();
    await openPreview();
    fireEvent.click(box(0));
    change();
    expect(screen.queryByTestId('cf-def-commit')).toBeNull();
    expect(screen.queryByTestId('cf-def-row-0')).toBeNull();
    fireEvent.click(screen.getByTestId('cf-def-preview'));
    await screen.findByTestId('cf-def-row-0');
    expect(box(0)).toBeChecked();
  });

  it.each([...changes, [
    'a name', () => fireEvent.change(screen.getByTestId('cf-def-name-udf0'), { target: { value: 'Renamed' } }),
  ] as [string, () => void]])('%s, while the preview is under way: its answer is dropped', async (_what, change) => {
    startAsPartner();
    const former = formerAnswers();
    let answer!: () => void;
    const held = new Promise<void>((done) => { answer = done; });
    fetchWithAuthMock.mockImplementation(async (url: string, init: { body: string }) => {
      if (url === '/custom-fields/import/preview') await held;
      return former(url, init) as Promise<Response>;
    });
    const csv = 'UDF Slot\nudf0\n';
    const file = new File([csv], 'a.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
    fireEvent.change(screen.getByTestId('cf-def-file-input'), { target: { files: [file] } });
    fireEvent.click(await screen.findByTestId('cf-def-preview'));
    change();
    await act(async () => { answer(); await held; await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.queryByTestId('cf-def-row-0')).toBeNull();
    expect(screen.getByTestId('cf-def-preview')).toBeEnabled();
  });
});
