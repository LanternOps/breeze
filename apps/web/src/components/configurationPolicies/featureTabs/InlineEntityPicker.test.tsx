import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const m = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: m.fetchWithAuth, registerOrgIdProvider: vi.fn() }));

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

/** A stand-in for a list route: pages of 100, and a search when the route has one. */
const rowsOf = (total: number, name: string) => Array.from({ length: total }, (_, i) => ({ id: `r${i + 1}`, name: `${name} ${i + 1}` }));
const listRoute = (all: { id: string; name: string }[], fail?: (url: string) => boolean) =>
  m.fetchWithAuth.mockImplementation(async (url: string) => {
    if (fail?.(url)) return json({}, 500);
    const q = new URLSearchParams(url.split('?')[1]);
    const page = Number(q.get('page') ?? 1);
    const found = all.filter((r) => r.name.includes(q.get('search') ?? ''));
    return json({ data: found.slice((page - 1) * 100, page * 100), pagination: { page, limit: 100, total: found.length } });
  });
const urls = () => m.fetchWithAuth.mock.calls.map(([url]) => String(url));
const type = (value: string) => fireEvent.change(screen.getByRole('textbox'), { target: { value } });

describe('InlineEntityPicker with the search of the server', () => {
  beforeEach(() => vi.clearAllMocks());
  const mount = (props: Partial<React.ComponentProps<typeof InlineEntityPicker>> = {}) => {
    const onChange = vi.fn();
    const result = render(
      <InlineEntityPicker value="" onChange={onChange} endpoint="/scripts?limit=200" itemEndpoint="/scripts" serverSearch label="Script" placeholder="Select a script..." {...props} />,
    );
    return { onChange, ...result };
  };

  it('sends the typed text once typing pauses, and finds a row outside of the first page', async () => {
    listRoute([...rowsOf(140, 'Alpha'), { id: 'z', name: 'Zulu' }]);
    const { onChange } = mount();
    fireEvent.click(trigger());
    await screen.findByText('Alpha 1');
    expect(screen.getByTestId('inline-entity-picker-partial')).toHaveTextContent('Shows 100 of 141');
    type('Z'); type('Zu'); type('Zulu ');
    fireEvent.click(await screen.findByText('Zulu'));
    expect(onChange).toHaveBeenCalledWith('z');
    expect(urls()).toEqual(['/scripts?limit=200', '/scripts?limit=200&search=Zulu']);
  });

  it('shows what the server found, also when the name does not hold the text', async () => {
    m.fetchWithAuth.mockImplementation(async (url: string) =>
      json({ data: url.includes('search=') ? [{ id: 'd', name: 'Found by its description' }] : PART.data }));
    mount();
    fireEvent.click(trigger());
    await screen.findByText('Alpha');
    type('disk');
    expect(await screen.findByText('Found by its description')).toBeInTheDocument();
    expect(screen.queryByText('Alpha')).toBeNull();
  });

  it('counts the matches during a search and reads more of them on demand', async () => {
    listRoute([...rowsOf(150, 'Alpha'), ...rowsOf(30, 'Beta').map((r) => ({ ...r, id: `b${r.id}` }))]);
    mount();
    fireEvent.click(trigger());
    await screen.findByText('Alpha 1');
    type('Alpha');
    await waitFor(() => expect(screen.getByTestId('inline-entity-picker-partial')).toHaveTextContent('Shows 100 of 150'));
    // A browser gives a pressed button focus; `fireEvent` does not.
    screen.getByTestId('inline-entity-picker-more').focus();
    fireEvent.click(screen.getByTestId('inline-entity-picker-more'));
    const next = (await screen.findByText('Alpha 101')).closest('button');
    expect(urls().at(-1)).toBe('/scripts?limit=200&search=Alpha&page=2');
    expect(screen.queryByTestId('inline-entity-picker-partial')).toBeNull();
    // The button that had focus is gone: focus goes to the first new row.
    await waitFor(() => expect(next).toHaveFocus());
  });

  it('keeps the rows and moves focus to Retry when "Show more" fails; Retry reads that page', async () => {
    let broken = true;
    listRoute(rowsOf(140, 'Alpha'), (url) => broken && url.includes('page=2'));
    mount();
    fireEvent.click(trigger());
    await screen.findByText('Alpha 1');
    screen.getByTestId('inline-entity-picker-more').focus();
    fireEvent.click(screen.getByTestId('inline-entity-picker-more'));
    const retry = await screen.findByTestId('inline-entity-picker-error-retry');
    await waitFor(() => expect(retry).toHaveFocus());
    expect(screen.getByText('Alpha 100')).toBeInTheDocument();
    broken = false;
    fireEvent.click(retry);
    expect(await screen.findByText('Alpha 140')).toBeInTheDocument();
    expect(urls().filter((url) => url === '/scripts?limit=200')).toHaveLength(1);
  });

  it('keeps focus in the search while the results change', async () => {
    listRoute([...rowsOf(3, 'Alpha'), { id: 'z', name: 'Zulu' }]);
    mount();
    fireEvent.click(trigger());
    await screen.findByText('Alpha 1');
    expect(screen.getByRole('textbox')).toHaveFocus();
    type('Zulu');
    await waitFor(() => expect(screen.queryByText('Alpha 1')).toBeNull());
    await screen.findByText('Zulu');
    expect(screen.getByRole('textbox')).toHaveFocus();
  });

  it('never lets an older answer replace a newer one', async () => {
    const answers = new Map<string, (r: Response) => void>();
    m.fetchWithAuth.mockImplementation((url: string) =>
      url.includes('search=') ? new Promise<Response>((resolve) => answers.set(url, resolve)) : Promise.resolve(json(PART)));
    mount();
    fireEvent.click(trigger());
    await screen.findByText('Alpha');
    type('one');
    await waitFor(() => expect(answers.size).toBe(1));
    type('two');
    await waitFor(() => expect(answers.size).toBe(2));
    await act(async () => answers.get('/scripts?limit=200&search=two')!(json({ data: [{ id: 't', name: 'Second' }] })));
    await act(async () => answers.get('/scripts?limit=200&search=one')!(json({ data: [{ id: 'o', name: 'First' }] })));
    expect(screen.getByText('Second')).toBeInTheDocument();
    expect(screen.queryByText('First')).toBeNull();
  });

  it('says that there is no match only when the server said so; a failed search has Retry', async () => {
    let broken = true;
    listRoute(rowsOf(3, 'Alpha'), (url) => broken && url.includes('search='));
    mount();
    fireEvent.click(trigger());
    await screen.findByText('Alpha 1');
    type('zulu');
    // Not known yet.
    expect(screen.queryByText('No matches')).toBeNull();
    expect(await screen.findByTestId('inline-entity-picker-error')).toBeInTheDocument();
    expect(screen.queryByText('No matches')).toBeNull();
    broken = false;
    fireEvent.click(screen.getByTestId('inline-entity-picker-error-retry'));
    expect(await screen.findByText('No matches')).toBeInTheDocument();
  });

  it('keeps the stored choice named and selected through a search and a failed one', async () => {
    m.fetchWithAuth.mockImplementation(async (url: string) =>
      url === '/scripts/s9' ? json({ id: 's9', name: 'Nightly cleanup' }) : url.includes('search=bad') ? json({}, 500) : json(url.includes('search=') ? { data: [] } : PART));
    const { onChange } = mount({ value: 's9' });
    await waitFor(() => expect(trigger()).toHaveTextContent('Nightly cleanup'));
    fireEvent.click(trigger());
    type('nothing');
    await screen.findByText('No matches');
    expect(trigger()).toHaveTextContent('Nightly cleanup');
    type('bad');
    await screen.findByTestId('inline-entity-picker-error');
    expect(trigger()).toHaveTextContent('Nightly cleanup');
    expect(onChange).not.toHaveBeenCalled();
    expect(urls().filter((url) => url === '/scripts/s9')).toHaveLength(1);
  });

  it('names a row chosen from a search without reading it by its id', async () => {
    listRoute([...rowsOf(140, 'Alpha'), { id: 'z', name: 'Zulu' }]);
    const { onChange, rerender } = mount();
    fireEvent.click(trigger());
    await screen.findByText('Alpha 1');
    type('Zulu');
    fireEvent.click(await screen.findByText('Zulu'));
    rerender(<InlineEntityPicker value="z" onChange={onChange} endpoint="/scripts?limit=200" itemEndpoint="/scripts" serverSearch label="Script" />);
    expect(trigger()).toHaveTextContent('Zulu');
    expect(urls()).not.toContain('/scripts/z');
  });
});

describe('InlineEntityPicker for a route without a search', () => {
  beforeEach(() => vi.clearAllMocks());
  const mount = (value = '') =>
    render(<InlineEntityPicker value={value} onChange={vi.fn()} endpoint="/alerts/channels?limit=200" label="Channel" placeholder="Select a channel..." />);

  it('reads the further pages when it opens, and searches all of them', async () => {
    listRoute([...rowsOf(140, 'Mail'), { id: 'z', name: 'Pager' }]);
    mount();
    await waitFor(() => expect(trigger()).toHaveTextContent('Select a channel'));
    expect(urls()).toEqual(['/alerts/channels?limit=200']);
    fireEvent.click(trigger());
    type('pager');
    expect(await screen.findByText('Pager')).toBeInTheDocument();
    expect(urls()).toEqual(['/alerts/channels?limit=200', '/alerts/channels?limit=200&page=2']);
    expect(screen.queryByTestId('inline-entity-picker-partial')).toBeNull();
  });

  it('finds the name of a stored choice on a further page', async () => {
    listRoute([...rowsOf(140, 'Mail'), { id: 'z', name: 'Pager' }]);
    mount('z');
    await waitFor(() => expect(trigger()).toHaveTextContent('Pager'));
  });

  it('does not say "no matches" while a page is missing', async () => {
    listRoute(rowsOf(140, 'Mail'), (url) => url.includes('page=2'));
    mount();
    fireEvent.click(trigger());
    await screen.findByTestId('inline-entity-picker-error');
    type('zulu');
    expect(screen.queryByText('No matches')).toBeNull();
    expect(screen.getByTestId('inline-entity-picker-error')).toBeInTheDocument();
  });

  it('says that a row is missing when the list moved between two pages', async () => {
    const rows = rowsOf(150, 'Mail');
    m.fetchWithAuth.mockImplementation(async (url: string) =>
      json({ data: url.includes('page=2') ? rows.slice(99, 149) : rows.slice(0, 100), pagination: { total: 150 } }));
    mount();
    fireEvent.click(trigger());
    expect(await screen.findByTestId('inline-entity-picker-partial')).toHaveTextContent('149 of 150');
    expect(urls()).toHaveLength(2);
  });

  it('stops at a limit and names it', async () => {
    listRoute(rowsOf(2400, 'Mail'));
    mount();
    fireEvent.click(trigger());
    // Twenty requests, one after the other.
    const notice = await screen.findByTestId('inline-entity-picker-partial', {}, { timeout: 10_000 });
    expect(notice).toHaveTextContent('2000 of 2400');
    expect(notice).toHaveTextContent(/search looks only at these/i);
  }, 15_000);
});
