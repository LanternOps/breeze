import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const fetchWithAuthMock = vi.fn();
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuthMock(...a),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
// Two rows in one request, so that a second request can fail.
const limits = vi.hoisted(() => ({ rows: 100 }));
vi.mock('@breeze/shared', async (original) => ({
  ...(await original<typeof import('@breeze/shared')>()),
  get MAX_IMPORT_ROWS() { return limits.rows; },
}));

// What the step reports as unsaved.
const unsaved = vi.hoisted(() => ({ now: false }));
vi.mock('../settings/unsavedForms', () => ({ useUnsavedForm: (dirty: boolean) => { unsaved.now = dirty; } }));

import CustomFieldValueImportStep from './CustomFieldValueImportStep';

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

// Row 1 needs a picked device, row 3 has none.
const OUTCOMES = ['matched', 'ambiguous', 'link-match', 'not-found', 'matched'];
const EMPTY_RESULT = { appliedValues: 0, skippedValues: 0, failedValues: 0, rows: [], linksCreated: 0, errors: [] };
let importAnswers: Array<() => Promise<Response>> = [];

function importedHosts(): string[][] {
  return fetchWithAuthMock.mock.calls
    .filter(([url]) => url === '/devices/custom-fields/import')
    .map(([, init]) => (JSON.parse((init as { body: string }).body) as { rows: Array<{ hostname: string }> }).rows.map((r) => r.hostname));
}

async function openPreview() {
  const csv = `Hostname,Owner\n${OUTCOMES.map((_, i) => `H${i},x`).join('\n')}\n`;
  const file = new File([csv], 'values.csv', { type: 'text/csv' });
  Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
  fireEvent.change(screen.getByTestId('cf-val-file-input'), { target: { files: [file] } });
  await pressPreview();
  await screen.findByTestId('cf-import-table');
}

/** Preview is off until the field list was read. */
async function pressPreview() {
  await waitFor(() => expect(screen.getByTestId('cf-val-preview')).toBeEnabled());
  fireEvent.click(screen.getByTestId('cf-val-preview'));
}

const box = (index: number) => screen.getByTestId(`cf-import-select-${index}`);
const all = () => screen.getByTestId('cf-import-select-all') as HTMLInputElement;
const commit = () => screen.getByTestId('cf-val-commit');

function pickDeviceForRow1() {
  fireEvent.click(screen.getByTestId('cf-import-expand-1'));
  fireEvent.click(screen.getByTestId('cf-import-candidate-0-pick'));
}

async function pressImport(requests = 1) {
  const before = importedHosts().length;
  fireEvent.click(commit());
  await waitFor(() => expect(importedHosts()).toHaveLength(before + requests));
  return importedHosts().slice(before);
}

beforeEach(() => {
  limits.rows = 100;
  importAnswers = [];
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockImplementation((url: string, init?: { body: string }) => {
    if (url === '/devices/custom-fields/import/preview') {
      const { rows } = JSON.parse(init!.body) as { rows: Array<{ hostname: string }> };
      return json({
        rows: rows.map((r, index) => {
          const outcome = OUTCOMES[Number(r.hostname.slice(1))]!;
          return {
            index, outcome, organizationId: 'org-1', method: null, values: [],
            deviceId: outcome === 'matched' || outcome === 'link-match' ? `dev-${r.hostname}` : null,
            candidates: outcome === 'ambiguous'
              ? [{ deviceId: 'picked', hostname: 'H1', displayName: null, serialNumber: null, osType: null, status: null, enrolledAt: null, lastSeenAt: null, siteId: null, method: 'hostname' }]
              : [],
          };
        }),
      });
    }
    if (url === '/devices/custom-fields/import') return importAnswers.shift()?.() ?? json(EMPTY_RESULT);
    return json([{ fieldKey: 'owner', name: 'Owner', type: 'text' }]);
  });
  render(<CustomFieldValueImportStep organizationId="org-1" source="csv" />);
});

describe('devices whose values are imported', () => {
  it('sends every row with a found device when nothing was changed', async () => {
    await openPreview();
    expect(commit()).toHaveTextContent('3');
    expect(await pressImport()).toEqual([['H0', 'H2', 'H4']]);
  });

  it('leaves out a row whose tick was taken away, and sends it when it is ticked again', async () => {
    await openPreview();
    fireEvent.click(box(2));
    fireEvent.click(box(0));
    fireEvent.click(box(0));
    expect(await pressImport()).toEqual([['H0', 'H4']]);
  });

  it('sends a row that needed a device only once it is picked and ticked', async () => {
    await openPreview();
    pickDeviceForRow1();
    fireEvent.click(box(1));
    expect(commit()).toHaveTextContent('4');
    expect(await pressImport()).toEqual([['H0', 'H1', 'H2', 'H4']]);
  });

  it('sends no row twice after a later request failed', async () => {
    limits.rows = 2;
    await openPreview();
    importAnswers = [() => json(EMPTY_RESULT), () => json({ error: 'down' }, 500)];
    expect(await pressImport(2)).toEqual([['H0', 'H2'], ['H4']]);
    await waitFor(() => expect(commit()).toBeEnabled());
    expect(commit()).toHaveTextContent('1');
    expect(await pressImport()).toEqual([['H4']]);
  });

  it('forgets a tick and a picked device when the preview is read again', async () => {
    await openPreview();
    pickDeviceForRow1();
    fireEvent.click(box(1));
    fireEvent.click(screen.getByTestId('cf-val-preview'));
    await waitFor(() => expect(box(1)).not.toBeChecked());
    expect(await pressImport()).toEqual([['H0', 'H2', 'H4']]);
  });
});

describe('one tick for all rows with a found device', () => {
  it('shows the mixed state and never ticks a row with a picked device', async () => {
    await openPreview();
    pickDeviceForRow1();
    expect(all()).toBeChecked();
    fireEvent.click(box(0));
    expect(all().indeterminate).toBe(true);
    fireEvent.click(all());
    expect(all()).toBeChecked();
    expect(box(1)).not.toBeChecked();
  });

  it('ticks a range with Shift, without the row whose device was only picked', async () => {
    await openPreview();
    pickDeviceForRow1();
    fireEvent.click(all());
    expect(commit()).toBeDisabled();
    fireEvent.click(box(0));
    fireEvent.click(box(4), { shiftKey: true });
    expect(box(1)).not.toBeChecked();
    expect(await pressImport()).toEqual([['H0', 'H2', 'H4']]);
  });

  it('names the row of each tick', async () => {
    await openPreview();
    expect(box(0)).toHaveAccessibleName('Select H0');
  });
});

describe('work that is not finished', () => {
  it('counts as unsaved while the rest of an import is sent again, and after the mapping changed', async () => {
    limits.rows = 2;
    await openPreview();
    expect(unsaved.now).toBe(true);
    importAnswers = [() => json(EMPTY_RESULT), () => json({ error: 'down' }, 500)];
    await pressImport(2);
    await waitFor(() => expect(commit()).toBeEnabled());
    let answer!: (r: Response) => void;
    importAnswers = [() => new Promise<Response>((done) => { answer = done; })];
    await pressImport();
    expect(unsaved.now).toBe(true);
    await act(async () => answer(await json(EMPTY_RESULT)));
    await waitFor(() => expect(unsaved.now).toBe(false));
    fireEvent.change(screen.getByTestId('cf-val-map-Owner'), { target: { value: 'ignore' } });
    expect(unsaved.now).toBe(true);
  });

  it('offers no other file and no new preview while an import is written', async () => {
    await openPreview();
    importAnswers = [() => new Promise<Response>(() => {})];
    await pressImport();
    expect(screen.getByTestId('cf-val-preview')).toBeDisabled();
    expect(screen.getByTestId('cf-val-file-input')).toBeDisabled();
  });

  it('drops the preview of a file that was replaced meanwhile', async () => {
    const former = fetchWithAuthMock.getMockImplementation()!;
    let answer!: () => void;
    const held = new Promise<void>((done) => { answer = done; });
    fetchWithAuthMock.mockImplementation(async (url: string, init?: { body: string }) => {
      if (url === '/devices/custom-fields/import/preview') await held;
      return former(url, init) as Promise<Response>;
    });
    const load = (name: string, csv: string) => {
      const file = new File([csv], name, { type: 'text/csv' });
      Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
      fireEvent.change(screen.getByTestId('cf-val-file-input'), { target: { files: [file] } });
    };
    load('a.csv', 'Hostname,Owner\nH0,x\n');
    await pressPreview();
    load('b.csv', 'Hostname,Owner\nH4,x\n');
    await screen.findByText('b.csv');
    await act(async () => { answer(); await held; await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.queryByTestId('cf-import-table')).toBeNull();
    expect(screen.getByTestId('cf-val-preview')).toBeEnabled();
  });
});

describe('a preview that no longer fits', () => {
  const change = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
  const changes: Array<[string, () => void]> = [
    ['the mapping', () => change('cf-val-map-Owner', 'ignore')],
    ['a field key', () => change('cf-val-fieldkey-Owner', 'other_key')],
    ['the date format', () => change('cf-val-date-format', 'DD/MM/YYYY')],
    ['whether set values are replaced', () => change('cf-val-mode', 'update')],
    ['whether warranty data is replaced', () => fireEvent.click(screen.getByTestId('cf-val-override-warranty'))],
  ];

  it.each(changes)('after a change of %s, Import is off and says why until a new preview', async (_what, edit) => {
    await openPreview();
    edit();
    expect(commit()).toBeDisabled();
    expect(commit()).toHaveAccessibleDescription(/re-run preview before importing/);
    fireEvent.click(commit());
    expect(importedHosts()).toEqual([]);
    fireEvent.click(screen.getByTestId('cf-val-preview'));
    await waitFor(() => expect(commit()).toBeEnabled());
    expect(screen.queryByTestId('cf-val-preview-stale')).toBeNull();
    expect(await pressImport()).toEqual([['H0', 'H2', 'H4']]);
  });

  it.each(changes)('a change of %s while the preview is under way counts too', async (_what, edit) => {
    await openPreview();
    const former = fetchWithAuthMock.getMockImplementation()!;
    let answer!: () => void;
    const held = new Promise<void>((done) => { answer = done; });
    fetchWithAuthMock.mockImplementation(async (url: string, init?: { body: string }) => {
      if (url === '/devices/custom-fields/import/preview') await held;
      return former(url, init) as Promise<Response>;
    });
    fireEvent.click(screen.getByTestId('cf-val-preview'));
    edit();
    await act(async () => { answer(); await held; await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.getByTestId('cf-val-preview')).toBeEnabled();
    expect(screen.getByTestId('cf-val-preview-stale')).toBeInTheDocument();
    expect(commit()).toBeDisabled();
  });
});

it('a row that has its result cannot be ticked again until the next preview', async () => {
  limits.rows = 2;
  await openPreview();
  importAnswers = [() => json(EMPTY_RESULT), () => json({ error: 'down' }, 500)];
  await pressImport(2);
  await waitFor(() => expect(commit()).toBeEnabled());
  for (const index of [0, 2]) {
    expect(box(index)).toBeDisabled();
    expect(box(index)).toHaveAttribute('title', 'Already sent. Run the preview again to import this row once more.');
  }
  fireEvent.click(all());
  expect(all()).not.toBeChecked();
  fireEvent.click(all());
  fireEvent.click(box(4));
  fireEvent.click(box(0));
  fireEvent.click(box(4), { shiftKey: true });
  expect(commit()).toHaveTextContent('1');
  expect(await pressImport()).toEqual([['H4']]);
  await waitFor(() => expect(box(4)).toBeDisabled());
  expect(all()).toBeDisabled();
  limits.rows = 100;
  fireEvent.click(screen.getByTestId('cf-val-preview'));
  await waitFor(() => expect(box(0)).toBeEnabled());
  await waitFor(() => expect(commit()).toBeEnabled());
  expect(await pressImport()).toEqual([['H0', 'H2', 'H4']]);
});

describe('a field list that is late', () => {
  let answerFields: (status?: number) => Promise<void>;

  beforeEach(() => {
    cleanup();
    const former = fetchWithAuthMock.getMockImplementation()!;
    let answer!: (r: Response) => void;
    const held = new Promise<Response>((done) => { answer = done; });
    fetchWithAuthMock.mockImplementation((url: string, init?: { body: string }) =>
      (url === '/custom-fields' ? held.then((r) => r.clone()) : former(url, init)) as Promise<Response>);
    answerFields = (status = 200) => act(async () => {
      answer(await json([{ fieldKey: 'owner', name: 'Owner', type: 'text' }], status));
      await new Promise((r) => setTimeout(r, 20));
    });
    render(<CustomFieldValueImportStep organizationId="org-1" source="csv" />);
  });

  async function loadAndPressPreview() {
    await act(async () => {
      const csv = 'Hostname,Owner\nH0,x\n';
      const file = new File([csv], 'values.csv', { type: 'text/csv' });
      Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
      fireEvent.change(screen.getByTestId('cf-val-file-input'), { target: { files: [file] } });
    });
    await act(async () => { fireEvent.click(screen.getByTestId('cf-val-preview')); });
  }

  const importedValues = () => fetchWithAuthMock.mock.calls
    .filter(([url]) => url === '/devices/custom-fields/import')
    .map(([, init]) => (JSON.parse((init as { body: string }).body) as { rows: Array<{ values: unknown[] }> }).rows.map((r) => r.values));

  it('does not make a preview stale that the user did not change', async () => {
    await loadAndPressPreview();
    await answerFields();
    expect(screen.queryByTestId('cf-val-preview-stale')).toBeNull();
    fireEvent.click(screen.getByTestId('cf-val-preview'));
    await screen.findByTestId('cf-import-table');
    await pressImport();
    expect(importedValues()).toEqual([[[{ target: { kind: 'customField', fieldKey: 'owner' }, value: 'x' }]]]);
  });

  it('leaves Preview usable when the list cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await loadAndPressPreview();
    expect(screen.getByTestId('cf-val-preview')).toBeDisabled();
    await answerFields(500);
    fireEvent.click(screen.getByTestId('cf-val-preview'));
    await screen.findByTestId('cf-import-table');
    expect(await pressImport()).toEqual([['H0']]);
  });

  it('stops waiting after ten seconds, and a list that then changes the mapping makes the preview stale', async () => {
    cleanup();
    vi.useFakeTimers();
    try {
      render(<CustomFieldValueImportStep organizationId="org-1" source="csv" />);
      await loadAndPressPreview();
      await act(() => vi.advanceTimersByTimeAsync(9_999));
      expect(screen.getByTestId('cf-val-preview')).toBeDisabled();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(screen.getByTestId('cf-val-preview')).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
    fireEvent.click(screen.getByTestId('cf-val-preview'));
    await screen.findByTestId('cf-import-table');
    await waitFor(() => expect(commit()).toBeEnabled());
    await answerFields();
    expect(screen.getByTestId('cf-val-map-Owner')).toHaveValue('customField');
    expect(screen.getByTestId('cf-val-preview-stale')).toBeInTheDocument();
    expect(commit()).toBeDisabled();
  });
});
