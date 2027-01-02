import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', () => ({ fetchWithAuth: fetchMock }));

import ThirdPartyCatalogEditor, { type CatalogEditorInitial } from './ThirdPartyCatalogEditor';

const ENTRY = { id: '1', packageId: 'lodash', vendor: 'V', friendlyName: 'Lodash', defaultSeverity: 'low', breezeTested: true, notes: null, homepageUrl: null };
const field = () => screen.getByLabelText('OSV ecosystem') as HTMLSelectElement;
const save = () => fireEvent.click(screen.getByTestId('catalog-editor-submit'));

function open(initial?: CatalogEditorInitial) {
  const onSaved = vi.fn();
  const onClose = vi.fn();
  render(<ThirdPartyCatalogEditor initial={initial} onClose={onClose} onSaved={onSaved} />);
  return { onSaved, onClose };
}
async function sent() {
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  return JSON.parse(String(fetchMock.mock.calls[0]![1].body)) as Record<string, unknown>;
}

beforeEach(() => {
  fetchMock.mockReset().mockImplementation(async () => new Response(JSON.stringify({ id: '1' }), { status: 200 }));
});

describe('ThirdPartyCatalogEditor — the ecosystem of the search for weaknesses (#14905)', () => {
  it('may stay empty on a new entry, and says what that means', async () => {
    open();
    expect(field().value).toBe('');
    expect(field()).toHaveAccessibleDescription(/Without an ecosystem, nothing is looked up\.$/);
    for (const id of ['packageId', 'vendor', 'friendlyName']) fireEvent.change(screen.getByTestId(`catalog-editor-${id}`), { target: { value: 'x' } });
    save();
    expect(await sent()).toMatchObject({ osvEcosystem: null });
  });

  it('sends the chosen one', async () => {
    const { onSaved } = open(ENTRY);
    fireEvent.change(field(), { target: { value: 'npm' } });
    save();
    expect(await sent()).toMatchObject({ osvEcosystem: 'npm' });
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it('shows a stored one that is not on the list, and keeps it when something else is saved', async () => {
    open({ ...ENTRY, osvEcosystem: 'Debian:12' });
    expect(field().value).toBe('Debian:12');
    fireEvent.change(screen.getByTestId('catalog-editor-vendor'), { target: { value: 'W' } });
    save();
    expect(await sent()).toMatchObject({ vendor: 'W', osvEcosystem: 'Debian:12' });
  });

  it('can be taken off', async () => {
    open({ ...ENTRY, osvEcosystem: 'npm' });
    fireEvent.change(field(), { target: { value: '' } });
    save();
    expect(await sent()).toMatchObject({ osvEcosystem: null });
  });

  it('a changed one is not thrown away without a question', async () => {
    const { onClose } = open(ENTRY);
    fireEvent.change(field(), { target: { value: 'PyPI' } });
    fireEvent.click(screen.getByTestId('catalog-editor-cancel'));
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});
