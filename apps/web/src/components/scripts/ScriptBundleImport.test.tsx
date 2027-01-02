import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

import { ScriptBundleExportModal, ScriptBundleImportModal } from './ScriptBundleImport';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel: (s: { user: { canManagePartnerWide: boolean } }) => unknown) =>
    sel({ user: { canManagePartnerWide: false } })
}));

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const showToastMock = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToastMock(a) }));

vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign(
    (sel: (s: { currentOrgId: string | null }) => unknown) => sel({ currentOrgId: 'org-1' }),
    { getState: () => ({ currentOrgId: 'org-1', organizations: [] }) }
  )
}));

vi.mock('@/lib/authScope', () => ({
  getJwtClaims: () => ({ scope: 'organization', partnerId: null }),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'organization', partnerId: null } })
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);
const navigateToMock = vi.mocked(navigateTo);

const jsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERROR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

async function pickLooseFile(name = 'Move-CoveStorage.ps1') {
  const file = new File(['Write-Host hi'], name, { type: 'text/plain' });
  Object.defineProperty(file, 'text', { value: () => Promise.resolve('Write-Host hi') });
  const input = screen.getByTestId('bundle-import-file-input');
  fireEvent.change(input, { target: { files: [file] } });
  await screen.findByTestId('bundle-import-submit');
  await waitFor(() => expect(screen.getByTestId('bundle-import-submit')).not.toBeDisabled());
}

describe('ScriptBundleImportModal — post-import success screen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/scripts/bundle/preview') {
        return jsonResponse({ entries: [{ index: 0, name: 'Move-CoveStorage', status: 'new' }] });
      }
      if (url === '/scripts/bundle/import' && init?.method === 'POST') {
        return jsonResponse({
          imported: 1,
          skipped: 0,
          renamed: 0,
          versioned: 0,
          errors: [],
          scripts: [{ index: 0, name: 'Move-CoveStorage', action: 'imported', scriptId: 'script-9' }]
        });
      }
      return jsonResponse({}, false, 404);
    });
  });

  it('replaces the picker with a success panel listing the imported script, and Open navigates to it', async () => {
    render(<ScriptBundleImportModal isOpen onClose={vi.fn()} onImported={vi.fn()} />);
    await pickLooseFile();

    fireEvent.click(screen.getByTestId('bundle-import-submit'));

    const panel = await screen.findByTestId('bundle-import-result');
    expect(panel).toHaveTextContent('Import complete');
    expect(panel).toHaveTextContent('Move-CoveStorage');
    // The file picker and the SYSTEM warning belong to the intake step only.
    expect(screen.queryByTestId('bundle-import-choose-files')).not.toBeInTheDocument();
    expect(screen.queryByTestId('bundle-import-system-warning')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('bundle-import-open-script'));
    expect(navigateToMock).toHaveBeenCalledWith('/scripts/script-9');
  });

  it('stays open on X, Cancel and Escape while the import runs, and then says what was not written', async () => {
    const usual = fetchWithAuthMock.getMockImplementation()!;
    let answer!: (r: Response) => void;
    fetchWithAuthMock.mockImplementation((input, init) => (String(input) === '/scripts/bundle/import'
      ? new Promise<Response>((resolve) => { answer = resolve; }) : usual(input, init)));
    const onClose = vi.fn();
    render(<ScriptBundleImportModal isOpen onClose={onClose} onImported={vi.fn()} />);
    await pickLooseFile();
    fireEvent.click(screen.getByTestId('bundle-import-submit'));
    await waitFor(() => expect(answer).toBeTypeOf('function'));

    expect(screen.getByTestId('bundle-import-close')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    fireEvent.click(screen.getByTestId('bundle-import-close'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      answer(jsonResponse({
        imported: 1, skipped: 0, renamed: 0, versioned: 0, errors: [{ index: 1, name: 'B', error: 'too large' }],
        scripts: [{ index: 0, name: 'A', action: 'imported', scriptId: 's-a' }],
      }));
    });
    expect(screen.getByTestId('bundle-import-outcome')).toHaveAttribute('data-outcome', 'warning');
    expect(showToastMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('bundle-import-close'));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('shows a per-script Open link for every written script when more than one was imported', async () => {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/scripts/bundle/preview') {
        return jsonResponse({ entries: [{ index: 0, name: 'A', status: 'new' }] });
      }
      if (url === '/scripts/bundle/import' && init?.method === 'POST') {
        return jsonResponse({
          imported: 1,
          skipped: 1,
          renamed: 1,
          versioned: 0,
          errors: [],
          scripts: [
            { index: 0, name: 'A', action: 'imported', scriptId: 's-a' },
            { index: 1, name: 'B', action: 'renamed', finalName: 'B (2)', scriptId: 's-b' },
            { index: 2, name: 'C', action: 'skipped', scriptId: 's-c' }
          ]
        });
      }
      return jsonResponse({}, false, 404);
    });
    render(<ScriptBundleImportModal isOpen onClose={vi.fn()} onImported={vi.fn()} />);
    await pickLooseFile('A.ps1');
    fireEvent.click(screen.getByTestId('bundle-import-submit'));

    await screen.findByTestId('bundle-import-result');
    // Skipped entries wrote nothing — no link for them; no single "Open script" CTA either.
    expect(screen.queryByTestId('bundle-import-open-script')).not.toBeInTheDocument();
    const rows = screen.getAllByTestId('bundle-import-result-row');
    expect(rows).toHaveLength(2);
    expect(rows[1]).toHaveTextContent('B (2)');
    fireEvent.click(screen.getByTestId('bundle-import-result-open-s-b'));
    expect(navigateToMock).toHaveBeenCalledWith('/scripts/s-b');
  });
});

const bundleJson = JSON.stringify({
  bundleVersion: 1,
  scripts: [
    { name: 'legacy-script', osTypes: ['linux'], language: 'bash', content: 'echo hi' }
  ]
});

/** Upload the fixed one-script bundle above via the hidden file input. */
async function uploadBundle() {
  const file = new File([bundleJson], 'bundle.json', { type: 'application/json' });
  const input = screen.getByTestId('bundle-import-file-input');
  fireEvent.change(input, { target: { files: [file] } });
  // Uploading triggers a preview request first.
  await screen.findByTestId('bundle-import-mode');
}

describe('ScriptBundleImportModal legacy tagging (#5654)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/scripts/bundle/preview')) {
        return jsonResponse({ entries: [{ index: 0, name: 'legacy-script', status: 'new' }] });
      }
      if (url.includes('/scripts/bundle/import')) {
        return jsonResponse({ imported: 1, skipped: 0, renamed: 0, versioned: 0, errors: [] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
  });

  it('renders the "Tag as legacy import" checkbox unchecked by default', async () => {
    render(<ScriptBundleImportModal isOpen onClose={vi.fn()} onImported={vi.fn()} />);
    await uploadBundle();
    const checkbox = screen.getByTestId('bundle-import-tag-legacy') as HTMLInputElement;
    expect(checkbox).not.toBeChecked();
  });

  it('sends NO tags key when the checkbox is left unchecked', async () => {
    render(<ScriptBundleImportModal isOpen onClose={vi.fn()} onImported={vi.fn()} />);
    await uploadBundle();
    fireEvent.click(screen.getByTestId('bundle-import-submit'));

    await waitFor(() =>
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        '/scripts/bundle/import',
        expect.anything()
      )
    );
    const importCall = fetchWithAuthMock.mock.calls.find(([url]) => url === '/scripts/bundle/import');
    const body = JSON.parse(importCall![1]!.body as string);
    expect(body).not.toHaveProperty('tags');
  });

  it('sends tags: ["legacy-import"] when the checkbox is checked', async () => {
    render(<ScriptBundleImportModal isOpen onClose={vi.fn()} onImported={vi.fn()} />);
    await uploadBundle();
    fireEvent.click(screen.getByTestId('bundle-import-tag-legacy'));
    fireEvent.click(screen.getByTestId('bundle-import-submit'));

    await waitFor(() =>
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        '/scripts/bundle/import',
        expect.anything()
      )
    );
    const importCall = fetchWithAuthMock.mock.calls.find(([url]) => url === '/scripts/bundle/import');
    const body = JSON.parse(importCall![1]!.body as string);
    expect(body.tags).toEqual(['legacy-import']);
  });

  it('shows a one-line hint under the checkbox', async () => {
    render(<ScriptBundleImportModal isOpen onClose={vi.fn()} onImported={vi.fn()} />);
    await uploadBundle();
    expect(screen.getByText(/legacy-import tag/i)).toBeInTheDocument();
  });
});

describe('ScriptBundleImportModal import button pluralization (sweep paper cut #20)', () => {
  it('says "Import 1 script" (singular) for a one-script bundle', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/scripts/bundle/preview')) {
        return jsonResponse({ entries: [{ index: 0, name: 'legacy-script', status: 'new' }] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    render(<ScriptBundleImportModal isOpen onClose={vi.fn()} onImported={vi.fn()} />);
    await uploadBundle();
    // Exact match: `toHaveTextContent('Import 1 script')` would also pass
    // against the buggy "Import 1 scripts" (substring match), which is
    // exactly the bug this test exists to catch.
    expect(screen.getByTestId('bundle-import-submit')).toHaveTextContent('Import 1 script', {
      normalizeWhitespace: true
    });
    expect(screen.getByTestId('bundle-import-submit').textContent?.trim()).toBe('Import 1 script');
  });

  it('says "Import 2 scripts" (plural) for a two-script bundle', async () => {
    const twoScriptBundle = JSON.stringify({
      bundleVersion: 1,
      scripts: [
        { name: 'legacy-script-a', osTypes: ['linux'], language: 'bash', content: 'echo a' },
        { name: 'legacy-script-b', osTypes: ['linux'], language: 'bash', content: 'echo b' }
      ]
    });
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/scripts/bundle/preview')) {
        return jsonResponse({
          entries: [
            { index: 0, name: 'legacy-script-a', status: 'new' },
            { index: 1, name: 'legacy-script-b', status: 'new' }
          ]
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    render(<ScriptBundleImportModal isOpen onClose={vi.fn()} onImported={vi.fn()} />);
    const file = new File([twoScriptBundle], 'bundle.json', { type: 'application/json' });
    fireEvent.change(screen.getByTestId('bundle-import-file-input'), { target: { files: [file] } });
    await screen.findByTestId('bundle-import-mode');
    expect(screen.getByTestId('bundle-import-submit')).toHaveTextContent('Import 2 scripts');
  });
});

describe('ScriptBundleExportModal: the list of scripts', () => {
  const rows = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({ id: `s${from + i}`, name: `Script ${from + i}`, language: 'bash' }));
  /** Answers page `n` with `pages[n - 1]`; a number is a failed page. */
  const serve = (pages: Array<unknown[] | number>, total: number) =>
    fetchWithAuthMock.mockImplementation(async (input) => {
      const page = pages[Number(new URLSearchParams(String(input).split('?')[1]).get('page')) - 1] ?? [];
      return typeof page === 'number' ? jsonResponse({}, false, page) : jsonResponse({ data: page, pagination: { total } });
    });
  const show = () => render(<ScriptBundleExportModal isOpen onClose={vi.fn()} />);
  beforeEach(() => fetchWithAuthMock.mockReset());

  it.each([
    ['the first page', [500]],
    ['a later page', [rows(1, 100), 500]],
  ])('%s failed: an error with Retry, no part of the list and no "none"', async (_case, pages) => {
    serve(pages, 150);
    show();
    expect(await screen.findByTestId('bundle-export-error')).toHaveTextContent('The scripts could not be loaded');
    expect(screen.queryByText('Script 1')).toBeNull();
    expect(screen.queryByText('No scripts available to export.')).toBeNull();
    expect(screen.queryByTestId('bundle-export-select-all')).toBeNull();

    serve([rows(1, 100), rows(101, 50)], 150);
    fireEvent.click(screen.getByTestId('bundle-export-error-retry'));
    expect(await screen.findByText('Script 150')).toBeInTheDocument();
    expect(screen.queryByTestId('bundle-export-incomplete')).toBeNull();
  });

  it('an answer without a list is a failure, not "none"', async () => {
    fetchWithAuthMock.mockResolvedValue(jsonResponse({}));
    show();
    expect(await screen.findByTestId('bundle-export-error')).toBeInTheDocument();
  });

  it('says so when the server counts more scripts than it sent', async () => {
    serve([rows(1, 40)], 60);
    show();
    expect(await screen.findByTestId('bundle-export-incomplete')).toHaveTextContent('it shows 40 scripts, and there are more');
    expect(screen.getByText('Script 40')).toBeInTheDocument();
  });

  it('an empty library says that', async () => {
    serve([[]], 0);
    show();
    expect(await screen.findByText('No scripts available to export.')).toBeInTheDocument();
  });
});

describe('ScriptBundleImportModal says how the import went', () => {
  const importWith = async (answer: object) => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockImplementation(async (input) => jsonResponse(String(input).endsWith('/preview')
      ? { entries: [{ index: 0, name: 'Move-CoveStorage', status: 'new' }] }
      : { imported: 0, skipped: 0, renamed: 0, versioned: 0, errors: [], scripts: [], ...answer }));
    render(<ScriptBundleImportModal isOpen onClose={vi.fn()} onImported={vi.fn()} />);
    await pickLooseFile();
    fireEvent.click(screen.getByTestId('bundle-import-submit'));
    return screen.findByTestId('bundle-import-outcome');
  };
  const failure = { index: 1, name: 'Broken', error: 'No content' };
  const written = { index: 0, name: 'Move-CoveStorage', action: 'imported', scriptId: 's-1' };
  const successToasts = () => showToastMock.mock.calls.filter(([toast]) => toast.type === 'success');

  it.each([
    ['nothing written, with errors', { errors: [failure] }, 'No script was imported. The reasons are below.'],
    ['nothing written, all skipped', { skipped: 1, scripts: [{ index: 0, name: 'Move-CoveStorage', action: 'skipped' }] }, 'Nothing was imported: every script was skipped.'],
    ['a part written', { imported: 1, scripts: [written], errors: [failure] }, 'Only a part of the scripts was imported. The reasons are below.'],
  ])('%s is a warning, not a success', async (_name, answer, text) => {
    const outcome = await importWith(answer);
    expect(outcome).toHaveTextContent(text);
    expect(outcome).toHaveAttribute('data-outcome', 'warning');
    expect(successToasts()).toHaveLength(0);
  });

  it('all written is a success', async () => {
    const outcome = await importWith({ imported: 1, scripts: [written] });
    expect(outcome).toHaveAttribute('data-outcome', 'success');
    expect(successToasts()).toHaveLength(1);
  });
});

describe('the bundle windows are dialogs', () => {
  beforeEach(() => fetchWithAuthMock.mockResolvedValue(jsonResponse({ data: [], pagination: { total: 0 } })));
  it.each([
    ['Export script bundle', (onClose: () => void) => <ScriptBundleExportModal isOpen onClose={onClose} />],
    ['Import script bundle', (onClose: () => void) => <ScriptBundleImportModal isOpen onClose={onClose} onImported={vi.fn()} />],
  ])('%s has a name and closes on Escape', async (name, dialog) => {
    const onClose = vi.fn();
    render(dialog(onClose));
    fireEvent.keyDown(await screen.findByRole('dialog', { name }), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });
});

// jsdom has no layout: the classes stand for it. Two long labels do not fit beside each other on a phone.
it('the buttons at the foot of the import window wrap, and grow with their words', () => {
  render(<ScriptBundleImportModal isOpen onClose={vi.fn()} onImported={vi.fn()} />);
  const submit = screen.getByTestId('bundle-import-submit');
  const foot = submit.parentElement!;
  expect(foot).toHaveClass('flex-wrap');
  for (const button of within(foot).getAllByRole('button')) {
    expect(button).toHaveClass('min-h-10');
    expect(button).not.toHaveClass('h-10');
  }
});

describe('ScriptBundleExportModal: the scripts that are exported', () => {
  let exported: string[][];
  const box = (n: number) => screen.getByTestId(`bundle-export-check-s${n}`);
  const all = () => screen.getByTestId('bundle-export-select-all') as HTMLInputElement;
  const submit = () => screen.getByTestId('bundle-export-submit');

  async function open(count = 5) {
    const data = Array.from({ length: count }, (_, i) => ({ id: `s${i + 1}`, name: `Script ${i + 1}`, language: 'bash' }));
    fetchWithAuthMock.mockImplementation(async (input) => {
      const query = new URLSearchParams(String(input).split('?')[1]);
      if (String(input).startsWith('/scripts/bundle/export')) {
        exported.push(query.get('ids')!.split(','));
        return jsonResponse({}, false);
      }
      const page = Number(query.get('page'));
      return jsonResponse({ data: data.slice((page - 1) * 100, page * 100), pagination: { total: count } });
    });
    render(<ScriptBundleExportModal isOpen onClose={vi.fn()} />);
    await screen.findByText(`Script ${count}`);
  }

  async function exportTicked() {
    fireEvent.click(submit());
    await waitFor(() => expect(exported).toHaveLength(1));
    expect(submit()).toHaveTextContent(`Export ${exported[0]!.length} selected`);
    return exported[0];
  }

  beforeEach(() => { exported = []; });

  it('names the language of a script, and says in the language of the page that the export failed', async () => {
    await open();
    expect(screen.getAllByText('Bash')).toHaveLength(5);
    fetchWithAuthMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.click(box(1));
    fireEvent.click(submit());
    await waitFor(() => expect(showToastMock).toHaveBeenLastCalledWith({ type: 'error', message: 'Failed to export scripts' }));
  });

  it('sends the one script that is ticked', async () => {
    await open();
    fireEvent.click(box(3));
    expect(await exportTicked()).toEqual(['s3']);
  });

  it('sends all scripts, without one whose tick was taken away again', async () => {
    await open();
    fireEvent.click(all());
    fireEvent.click(box(2));
    expect(await exportTicked()).toEqual(['s1', 's3', 's4', 's5']);
  });

  it('one tick for all stops at as many scripts as one file holds, and then clears', async () => {
    await open(203);
    fireEvent.click(box(203));
    fireEvent.click(all());
    expect(submit()).toBeEnabled();
    expect(all().indeterminate).toBe(true);
    expect(box(201)).toBeDisabled();
    expect(box(201)).toHaveAttribute('title', 'You can export up to 200 scripts per bundle.');
    const ids = (await exportTicked())!;
    expect(ids).toHaveLength(200);
    expect(ids).toContain('s203');
    fireEvent.click(all());
    expect(submit()).toBeDisabled();
  });

  it('says how many are chosen of how many, and how many a bundle holds', async () => {
    await open(203);
    const chosen = () => screen.getByTestId('bundle-export-chosen');
    // On a line of its own, so that the list stays where it is when the number grows.
    expect(chosen().parentElement).toBe(all().closest('.space-y-2'));
    expect(chosen()).toHaveTextContent('0 of 203 chosen. A bundle holds 200 scripts at most.');
    fireEvent.click(all());
    expect(chosen()).toHaveTextContent('200 of 203 chosen. A bundle holds 200 scripts at most.');
  });

  it('"Select all" takes what the search shows, and keeps what was chosen before', async () => {
    await open(203);
    fireEvent.click(box(5));
    const search = screen.getByTestId('bundle-export-search');
    fireEvent.change(search, { target: { value: 'SCRIPT 20' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(screen.getAllByTestId(/^bundle-export-check-/)).toHaveLength(5); // 20, 200 to 203
    expect(all()).not.toBeChecked();
    fireEvent.click(all());
    expect(all()).toBeChecked();
    expect(screen.getByTestId('bundle-export-chosen')).toHaveTextContent('6 of 203 chosen.');
    expect(await exportTicked()).toEqual(['s5', 's20', 's200', 's201', 's202', 's203']);
  });

  it('a full bundle stays full under a search, and a search without a match says so', async () => {
    await open(203);
    fireEvent.click(all());
    const search = screen.getByTestId('bundle-export-search');
    fireEvent.change(search, { target: { value: 'Script 203' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(box(203)).toBeDisabled();
    fireEvent.click(all());
    expect(screen.getByTestId('bundle-export-chosen')).toHaveTextContent('200 of 203 chosen.');
    fireEvent.change(search, { target: { value: 'nothing like it' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(screen.queryByTestId(/^bundle-export-check-/)).toBeNull();
    expect(screen.getByTestId('bundle-export-no-match')).toBeInTheDocument();
    expect(submit()).toBeEnabled();
  });

  it('a range with Shift stops there too', async () => {
    await open(203);
    fireEvent.click(box(1));
    fireEvent.click(box(203), { shiftKey: true });
    expect(await exportTicked()).toHaveLength(200);
  });

  it('one tick for all shows the mixed state and clears', async () => {
    await open();
    fireEvent.click(box(1));
    expect(all().indeterminate).toBe(true);
    fireEvent.click(all());
    expect(all()).toBeChecked();
    fireEvent.click(all());
    expect(submit()).toBeDisabled();
  });

  it('ticks a range with Shift', async () => {
    await open();
    fireEvent.click(box(4));
    fireEvent.click(box(2), { shiftKey: true });
    expect([...(await exportTicked())!].sort()).toEqual(['s2', 's3', 's4']);
  });
});
