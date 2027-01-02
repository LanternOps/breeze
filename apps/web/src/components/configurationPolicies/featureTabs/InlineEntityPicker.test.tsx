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
    ['its id cannot be read', '/scripts', 'Stored choice, not in this list'],
    ['there is no read by id', undefined, 'Stored choice s9, not in the first 1'],
  ])('says where it looked when %s, never the empty choice', async (_why, itemEndpoint, text) => {
    serve(json(PART));
    open('s9', itemEndpoint);
    await waitFor(() => expect(trigger()).toHaveTextContent(text));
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
const listRoute = (all: { id: string; name: string; description?: string }[], fail?: (url: string) => boolean, size = 100) =>
  m.fetchWithAuth.mockImplementation(async (url: string) => {
    if (fail?.(url)) return json({}, 500);
    const q = new URLSearchParams(url.split('?')[1]);
    const page = Number(q.get('page') ?? 1);
    const found = all.filter((r) => `${r.name}\n${r.description ?? ''}`.includes(q.get('search') ?? ''));
    return json({ data: found.slice((page - 1) * size, page * size), pagination: { page, limit: size, total: found.length } });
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
      json(url.includes('search=') ? { data: [{ id: 'd', name: 'Found by its description' }] } : PART));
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
    listRoute([...rowsOf(120, 'Alpha'), { id: 'z', name: 'Zulu' }]);
    mount();
    fireEvent.click(trigger());
    await screen.findByText('Alpha 1');
    await waitFor(() => expect(screen.getByRole('textbox')).toHaveFocus());
    type('Zulu');
    await waitFor(() => expect(screen.queryByText('Alpha 1')).toBeNull());
    await screen.findByText('Zulu');
    await waitFor(() => expect(screen.getByRole('textbox')).toHaveFocus());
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
    listRoute(rowsOf(120, 'Alpha'), (url) => broken && url.includes('search='));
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

  it('reads one page to name a stored choice, and the others only when it is opened', async () => {
    listRoute([...rowsOf(140, 'Mail'), { id: 'zebra-5678', name: 'Pager' }]);
    mount('zebra-5678');
    await waitFor(() => expect(trigger()).toHaveTextContent('Stored choice zebra-56, not in the first 100'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(urls()).toEqual(['/alerts/channels?limit=200']);
    fireEvent.click(trigger());
    await waitFor(() => expect(trigger()).toHaveTextContent('Pager'));
  });

  it('says that a stored choice is not in the list once all of it was read', async () => {
    listRoute(rowsOf(140, 'Mail'));
    mount('gone');
    await waitFor(() => expect(trigger()).toHaveTextContent('not in the first 100'));
    fireEvent.click(trigger());
    await waitFor(() => expect(trigger()).toHaveTextContent('Stored choice, not in this list'));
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

  it('reads the list once more when it moved between two pages, and then holds every row', async () => {
    const all = rowsOf(150, 'Mail');
    let rows = all;
    m.fetchWithAuth.mockImplementation(async (url: string) => {
      const from = url.includes('page=2') ? 100 : 0;
      const answer = json({ data: rows.slice(from, from + 100), pagination: { total: rows.length } });
      // Deleted after the first page was read: row 101 moves to the page that was read already.
      rows = all.slice(1);
      return answer;
    });
    mount();
    fireEvent.click(trigger());
    expect(await screen.findByText('Mail 101')).toBeInTheDocument();
    await waitFor(() => expect(urls()).toHaveLength(4));
    await waitFor(() => expect(screen.getByText('Mail 1').closest('button')).toBeDisabled());
    expect(screen.queryByTestId('inline-entity-picker-partial')).toBeNull();
  });

  it('says that the list may not be complete when it moves again', async () => {
    let total = 150;
    m.fetchWithAuth.mockImplementation(async (url: string) =>
      json({ data: url.includes('page=2') ? rowsOf(150, 'Mail').slice(100) : rowsOf(100, 'Mail'), pagination: { total: total-- } }));
    mount();
    fireEvent.click(trigger());
    expect(await screen.findByTestId('inline-entity-picker-partial')).toHaveTextContent('The list changed while it was read');
    expect(urls()).toHaveLength(4);
  });

  it('stops at a limit and names it', async () => {
    // Large pages: the limit counts rows, and every page draws the whole list again.
    listRoute(rowsOf(2400, 'Mail'), undefined, 1000);
    mount();
    fireEvent.click(trigger());
    const notice = await screen.findByTestId('inline-entity-picker-partial', {}, { timeout: 10_000 });
    expect(notice).toHaveTextContent('2000 of 2400');
    expect(notice).toHaveTextContent(/search looks only at these/i);
    expect(urls()).toHaveLength(2);
  }, 15_000);
});

describe('InlineEntityPicker finds what the rows show', () => {
  beforeEach(() => vi.clearAllMocks());
  const SCRIPTS = [
    { id: 'abcd1234-0000', name: 'Update Google Chrome', language: 'PowerShell', category: 'Maintenance' },
    { id: 'ffff9999-0000', name: 'Restart spooler', language: 'Bash', category: 'Printing' },
  ];
  const mount = (value = '') => {
    const props = {
      onChange: vi.fn(), endpoint: '/scripts?limit=200', itemEndpoint: '/scripts', serverSearch: true, label: 'Script',
      transform: (items: any[]) => items.map((s) => ({ id: s.id, name: s.name, extra: s.language && `${s.language} — ${s.category}` })),
    };
    return { props, ...render(<InlineEntityPicker {...props} value={value} />) };
  };
  const listed = () => [...document.querySelectorAll('[data-picker-row] .font-medium')].map((e) => e.textContent);

  it.each(['chrome', 'powershell', 'maintenance', 'ABCD12'])('searches a whole list here, without a request (%s)', async (text) => {
    listRoute(SCRIPTS);
    mount();
    fireEvent.click(trigger());
    await screen.findByText('Restart spooler');
    type(text);
    await waitFor(() => expect(listed()).toEqual(['Update Google Chrome']));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
    expect(listed()).toEqual(['Update Google Chrome']);
    expect(urls()).toEqual(['/scripts?limit=200']);
    type('nothing like it');
    expect(screen.getByText('No matches')).toBeInTheDocument();
  });

  it('shows the matches among the rows it has, then those of the server, each once', async () => {
    const both = { id: 'both', name: 'Remove chrome' };
    listRoute([SCRIPTS[0]!, both, ...rowsOf(120, 'Other'), { id: 'far', name: 'Old chrome cleanup' }]);
    mount();
    fireEvent.click(trigger());
    await screen.findByText('Remove chrome');
    type('chrome');
    // The rows that are here answer at once.
    expect(listed()).toEqual(['Update Google Chrome', 'Remove chrome']);
    await screen.findByText('Old chrome cleanup');
    expect(listed()).toEqual(['Update Google Chrome', 'Remove chrome', 'Old chrome cleanup']);
    expect(screen.queryByTestId('inline-entity-picker-partial')).toBeNull();
  });

  it('says that there is no match only when the server has answered too', async () => {
    let answer!: (r: Response) => void;
    m.fetchWithAuth.mockImplementation((url: string) =>
      url.includes('search=') ? new Promise<Response>((resolve) => { answer = resolve; }) : Promise.resolve(json(PART)));
    mount();
    fireEvent.click(trigger());
    await screen.findByText('Alpha');
    type('disk');
    await waitFor(() => expect(answer).toBeDefined());
    expect(screen.queryByText('No matches')).toBeNull();
    await act(async () => answer(json({ data: [], pagination: { total: 0 } })));
    expect(screen.getByText('No matches')).toBeInTheDocument();
  });

  it('counts its own matches and those of the server together', async () => {
    listRoute([SCRIPTS[0]!, ...rowsOf(150, 'chrome')]);
    mount();
    fireEvent.click(trigger());
    await screen.findByText('Update Google Chrome');
    type('chrome');
    // 150 on the server, and one that only the browser finds.
    await waitFor(() => expect(screen.getByTestId('inline-entity-picker-partial')).toHaveTextContent('Shows 101 of 151'));
    expect(listed()).toHaveLength(101);
    fireEvent.click(screen.getByTestId('inline-entity-picker-more'));
    await waitFor(() => expect(listed()).toHaveLength(151));
    expect(screen.queryByTestId('inline-entity-picker-partial')).toBeNull();
  });

  it('still asks the server when the list moved and pages of it are not read', async () => {
    const before = rowsOf(210, 'Tool');
    listRoute(before);
    mount();
    fireEvent.click(trigger());
    await screen.findByText('Tool 1');
    // Eight rows of the first page are deleted: 202 are left, and two pages of them are read again.
    listRoute(before.slice(8));
    fireEvent.click(screen.getByTestId('inline-entity-picker-more'));
    await waitFor(() => expect(screen.getByTestId('inline-entity-picker-partial')).toHaveTextContent('Shows 200 of 202'));
    type('Tool 210');
    expect(await screen.findByText('Tool 210')).toBeInTheDocument();
  });

  it('gives no count when fewer of the matches were read than of the list, and still reads more', async () => {
    listRoute(rowsOf(350, 'chrome'));
    mount();
    fireEvent.click(trigger());
    await screen.findByText('chrome 1');
    fireEvent.click(screen.getByTestId('inline-entity-picker-more'));
    await screen.findByText('chrome 200');
    type('chrome');
    // Which of the 200 rows here the server counts as well is known for the first 100 only.
    await waitFor(() => expect(screen.getByTestId('inline-entity-picker-partial')).toHaveTextContent('Not all entries are loaded yet.'));
    expect(listed()).toHaveLength(200);
    fireEvent.click(screen.getByTestId('inline-entity-picker-more'));
    await waitFor(() => expect(screen.getByTestId('inline-entity-picker-partial')).toHaveTextContent('Shows 200 of 350'));
  });

  it('does not say "no matches" when the list itself could not be read', async () => {
    listRoute(rowsOf(120, 'Alpha'), (url) => !url.includes('search='));
    mount();
    fireEvent.click(trigger());
    await screen.findByTestId('inline-entity-picker-error');
    type('zulu');
    await waitFor(() => expect(urls()).toContain('/scripts?limit=200&search=zulu'));
    await screen.findByTestId('inline-entity-picker-error');
    expect(screen.queryByText('No matches')).toBeNull();
  });

  it('takes the results of the earlier text away with the next key', async () => {
    listRoute([...rowsOf(120, 'Alpha'), { id: 'z', name: 'Zulu' }]);
    mount();
    fireEvent.click(trigger());
    await screen.findByText('Alpha 1');
    type('Zulu');
    await screen.findByText('Zulu');
    type('Zulus');
    expect(screen.queryByText('Zulu')).toBeNull();
  });

  it('shows the name of a picked row only for that row', async () => {
    listRoute([...rowsOf(120, 'Alpha'), { id: 'z', name: 'Zulu' }]);
    const { props, rerender } = mount();
    fireEvent.click(trigger());
    await screen.findByText('Alpha 1');
    type('Zulu');
    fireEvent.click(await screen.findByText('Zulu'));
    rerender(<InlineEntityPicker {...props} value="z" />);
    expect(trigger()).toHaveTextContent('Zulu');
    rerender(<InlineEntityPicker {...props} value="another" />);
    expect(trigger()).not.toHaveTextContent('Zulu');
  });

  it('keeps the focus request of "Show more" when it is pressed before the last render has settled', async () => {
    let list!: (r: Response) => void;
    m.fetchWithAuth.mockImplementation((url: string) =>
      url.includes('page=2') ? Promise.resolve(json({}, 500)) : new Promise<Response>((resolve) => { list = resolve; }));
    mount();
    fireEvent.click(trigger());
    let pressed = false;
    // Runs right after the button is drawn, before the effects of that render.
    const observer = new MutationObserver(() => {
      const more = screen.queryByTestId('inline-entity-picker-more');
      if (!more || pressed) return;
      pressed = true;
      more.focus();
      more.click();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    list(json(PART));
    const retry = await screen.findByTestId('inline-entity-picker-error-retry');
    observer.disconnect();
    await waitFor(() => expect(retry).toHaveFocus());
  });
});

describe('InlineEntityPicker with a server search that tells upper from lower case', () => {
  beforeEach(() => vi.clearAllMocks());
  const mount = () => render(
    <InlineEntityPicker
      value=""
      onChange={vi.fn()}
      endpoint="/scripts?limit=200"
      serverSearch
      serverSearchMatchesCase
      label="Script"
      transform={(items) => items.map((s) => ({ id: s.id, name: s.name, words: s.description }))}
    />,
  );
  const listed = () => [...document.querySelectorAll('[data-picker-row] .font-medium')].map((e) => e.textContent);
  const far = { id: 'z', name: 'Zulu Cleanup', description: 'Frees Disk space' };

  it.each(['zulu cleanup', 'frees disk'])('finds a script outside of the first page whatever the case (%s)', async (text) => {
    listRoute([...rowsOf(240, 'Alpha'), far]);
    mount();
    fireEvent.click(trigger());
    await screen.findByText('Alpha 1');
    // Opening it reads one page; the others only when somebody searches.
    expect(urls()).toEqual(['/scripts?limit=200']);
    type(text);
    await waitFor(() => expect(listed()).toEqual(['Zulu Cleanup']));
    expect(screen.queryByTestId('inline-entity-picker-partial')).toBeNull();
  });

  it('does not say "no matches" while a page is still read, and says that one failed', async () => {
    let answer!: (r: Response) => void;
    m.fetchWithAuth.mockImplementation((url: string) => {
      if (url.includes('search=')) return Promise.resolve(json({ data: [], pagination: { total: 0 } }));
      if (url.includes('page=2')) return new Promise<Response>((resolve) => { answer = resolve; });
      return Promise.resolve(json({ data: rowsOf(100, 'Alpha'), pagination: { total: 150 } }));
    });
    mount();
    fireEvent.click(trigger());
    await screen.findByText('Alpha 1');
    type('zulu');
    await waitFor(() => expect(urls().some((url) => url.includes('search=zulu'))).toBe(true));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(screen.queryByText('No matches')).toBeNull();

    await act(async () => answer(json({}, 500)));
    expect(screen.queryByText('No matches')).toBeNull();
    m.fetchWithAuth.mockImplementation(async () => json({ data: [far], pagination: { total: 150 } }));
    fireEvent.click(await screen.findByTestId('inline-entity-picker-error-retry'));
    expect(await screen.findByText('Zulu Cleanup')).toBeInTheDocument();
  });

  it('still asks the server when the list is longer than what is read of it', async () => {
    listRoute([...rowsOf(2400, 'Alpha'), far]);
    mount();
    fireEvent.click(trigger());
    await screen.findByText('Alpha 1');
    type('Zulu');
    expect(await screen.findByText('Zulu Cleanup')).toBeInTheDocument();
    expect(urls()).toContain('/scripts?limit=200&search=Zulu');
  }, 15_000);

  it('says how far it searched without regard to case when the list is longer than that', async () => {
    listRoute([...rowsOf(2400, 'Alpha'), far]);
    mount();
    fireEvent.click(trigger());
    await screen.findByText('Alpha 1');
    expect(screen.queryByTestId('inline-entity-picker-case')).toBeNull();
    type('zulu');
    expect(await screen.findByTestId('inline-entity-picker-case', {}, { timeout: 10_000 })).toHaveTextContent(
      'After the first 2,000 of 2,401, the search tells upper from lower case.',
    );
  }, 15_000);
});

describe('InlineEntityPicker asks for no more than somebody looks at', () => {
  beforeEach(() => vi.clearAllMocks());
  const picker = (props: Partial<React.ComponentProps<typeof InlineEntityPicker>> = {}) => (
    <InlineEntityPicker value="" onChange={vi.fn()} endpoint="/scripts?limit=200" serverSearch serverSearchMatchesCase label="Script" {...props} />
  );
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  /** The pages after the first wait until they are answered by hand. */
  const holdPages = (total: number) => {
    const waiting: (() => void)[] = [];
    m.fetchWithAuth.mockImplementation((url: string) => {
      if (url.includes('search=')) return Promise.resolve(json({ data: [], pagination: { total: 0 } }));
      const page = Number(new URLSearchParams(url.split('?')[1]).get('page') ?? 1);
      const answer = json({ data: rowsOf(100, 'Alpha').map((r) => ({ ...r, id: `p${page}-${r.id}` })), pagination: { total } });
      return page === 1 ? Promise.resolve(answer) : new Promise<Response>((resolve) => waiting.push(() => resolve(answer)));
    });
    return waiting;
  };

  it('a broad search is one request, and the next page of matches comes on demand', async () => {
    listRoute(rowsOf(2400, 'Alpha'));
    render(picker());
    fireEvent.click(trigger());
    await screen.findByText('Alpha 1');
    type('Alpha');
    await waitFor(() => expect(screen.getByTestId('inline-entity-picker-partial')).toHaveTextContent('Shows 100 of 2400'));
    await settle();
    expect(urls()).toEqual(['/scripts?limit=200', '/scripts?limit=200&search=Alpha']);
    // The rows that were not read may hold the word in other letters: that is said, not hidden.
    expect(screen.getByTestId('inline-entity-picker-case')).toHaveTextContent('After the first 100 of 2,400');
    fireEvent.click(screen.getByTestId('inline-entity-picker-more'));
    await screen.findByText('Alpha 101');
    await settle();
    expect(urls()).toHaveLength(3);
  });

  it('a second search after the pages were read is one request again', async () => {
    listRoute([...rowsOf(2400, 'Alpha'), { id: 'z', name: 'Zulu' }]);
    render(picker());
    fireEvent.click(trigger());
    await screen.findByText('Alpha 1');
    type('zulu');
    await screen.findByTestId('inline-entity-picker-case', {}, { timeout: 10_000 });
    const before = urls().length;
    type('Alpha');
    await waitFor(() => expect(urls().at(-1)).toContain('search=Alpha'));
    await settle();
    expect(urls()).toHaveLength(before + 1);
  }, 15_000);

  it.each(['is closed', 'is left'])('stops reading pages when the picker %s', async (how) => {
    const waiting = holdPages(1000);
    const view = render(picker());
    fireEvent.click(trigger());
    await screen.findByText('Alpha 1');
    type('zulu');
    await waitFor(() => expect(waiting).toHaveLength(1));
    if (how === 'is left') view.unmount();
    else fireEvent.click(trigger());
    await act(async () => waiting[0]!());
    await settle();
    expect(waiting).toHaveLength(1);
    if (how === 'is left') return;
    // Opened again it goes on where it stopped.
    fireEvent.click(trigger());
    await waitFor(() => expect(waiting).toHaveLength(2));
    expect(urls().at(-1)).toContain('page=3');
  });

  it('sends no search for text that was typed just before it was closed', async () => {
    listRoute(rowsOf(240, 'Alpha'));
    render(picker());
    fireEvent.click(trigger());
    await screen.findByText('Alpha 1');
    type('Alpha 2');
    fireEvent.click(trigger());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)); });
    expect(urls()).toEqual(['/scripts?limit=200']);
  });

  it('leaves out rows that cannot be used, and gives no count that would include them', async () => {
    const mixed = rowsOf(150, 'Alpha').map((r, i) => ({ ...r, orgId: i % 2 ? 'other' : null }));
    listRoute(mixed);
    render(picker({ usable: (row) => row.orgId === null }));
    fireEvent.click(trigger());
    await screen.findByText('Alpha 1');
    expect(screen.queryByText('Alpha 2')).toBeNull();
    expect(screen.getByTestId('inline-entity-picker-partial')).toHaveTextContent('Not all entries are loaded yet.');
    fireEvent.click(screen.getByTestId('inline-entity-picker-more'));
    expect(await screen.findByText('Alpha 149')).toBeInTheDocument();
    expect(screen.queryByText('Alpha 150')).toBeNull();
  });

  it('does not say "none" while the rows that were read are all of others and more can be read', async () => {
    listRoute([...rowsOf(100, 'Alpha').map((r) => ({ ...r, orgId: 'other' })), { id: 'z', name: 'Zulu', orgId: null } as never]);
    render(picker({ usable: (row) => row.orgId === null }));
    fireEvent.click(trigger());
    const more = await screen.findByTestId('inline-entity-picker-more');
    expect(screen.queryByText('None available')).toBeNull();
    fireEvent.click(more);
    expect(await screen.findByText('Zulu')).toBeInTheDocument();
  });
});
