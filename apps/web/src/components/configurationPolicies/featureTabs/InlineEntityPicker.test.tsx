import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const m = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: m.fetchWithAuth }));

import InlineEntityPicker from './InlineEntityPicker';

const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;
const PART = { data: [{ id: 's1', name: 'Alpha' }], pagination: { page: 1, limit: 100, total: 140 } };

/** Serves the list, and one row by its id. */
const serve = (list: Response | Promise<Response>, item: Response | Promise<Response> = json({}, 404)) =>
  m.fetchWithAuth.mockImplementation(async (url: string) => (url.startsWith('/scripts/') ? item : list));
const open = (value: string, itemEndpoint?: string, onChange = vi.fn()) => {
  render(
    <InlineEntityPicker value={value} onChange={onChange} endpoint="/scripts?limit=200" itemEndpoint={itemEndpoint} label="Script" placeholder="Select a script..." />,
  );
  return onChange;
};
const trigger = () => document.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;

describe('InlineEntityPicker when its list holds only a part', () => {
  beforeEach(() => vi.clearAllMocks());

  it('says how many of how many, and that the search looks only at these', async () => {
    serve(json(PART));
    open('');
    fireEvent.click(trigger());
    const notice = await screen.findByTestId('inline-entity-picker-partial');
    expect(notice).toHaveTextContent('Shows 1 of 140');
    expect(notice).toHaveTextContent(/search looks only at these/i);
    // Still said when the search finds nothing.
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'zulu' } });
    expect(screen.getByTestId('inline-entity-picker-partial')).toBeInTheDocument();
  });

  it('says nothing when the list is whole', async () => {
    serve(json({ data: PART.data, pagination: { total: 1 } }));
    open('');
    fireEvent.click(trigger());
    await screen.findByText('Alpha');
    expect(screen.queryByTestId('inline-entity-picker-partial')).toBeNull();
  });

  it('names a stored choice outside of the list by reading it by its id', async () => {
    serve(json(PART), json({ id: 's9', name: 'Nightly cleanup' }));
    const onChange = open('s9', '/scripts');
    await waitFor(() => expect(trigger()).toHaveTextContent('Nightly cleanup'));
    expect(m.fetchWithAuth).toHaveBeenCalledWith('/scripts/s9');
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each([
    ['its id cannot be read', '/scripts'],
    ['there is no read by id', undefined],
  ])('says "not in this list" when %s, never the empty choice', async (_why, itemEndpoint) => {
    serve(json(PART));
    open('s9', itemEndpoint);
    await waitFor(() => expect(trigger()).toHaveTextContent('Stored choice, not in this list'));
    expect(trigger()).not.toHaveTextContent('Select a script');
  });

  it('does not say "not in this list" when the list could not be read', async () => {
    serve(json({}, 500));
    open('s9');
    await waitFor(() => expect(trigger()).toHaveTextContent('Stored choice, its name could not be read'));
  });

  it('claims nothing while the list is being read', async () => {
    serve(new Promise<Response>(() => {}));
    open('s9', '/scripts');
    await waitFor(() => expect(trigger()).toHaveTextContent('Loading…'));
  });

  it('reads nothing by id for a choice the list holds', async () => {
    serve(json(PART));
    open('s1', '/scripts');
    await waitFor(() => expect(trigger()).toHaveTextContent('Alpha'));
    expect(m.fetchWithAuth).toHaveBeenCalledTimes(1);
  });
});
