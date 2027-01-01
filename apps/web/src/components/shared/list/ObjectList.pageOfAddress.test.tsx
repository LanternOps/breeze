import { useState } from 'react';
import { renderToString } from 'react-dom/server';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setHashParams, useHashParam } from '@/lib/useHashParam';
import { useHashParams } from '@/lib/useHashParams';
import { useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { ObjectList } from './ObjectList';
import type { ListColumn, ListQueryState, Page } from './types';

vi.mock('../Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

interface Pear { id: string; name: string }
const COLUMNS: ListColumn<Pear>[] = [{ id: 'name', label: 'Name', cell: (row) => row.name, locked: true, card: 'title' }];
const TABS: readonly string[] = [];

/** 200 pears of each kind, asked for by page; `asked` names the kind and the page of each request. */
let asked: string[] = [];
const sourceOf = (kind: string) => ({
  kind: 'server' as const,
  toServerQuery: (state: ListQueryState) => state,
  load: async ({ page }: ListQueryState): Promise<Page<Pear>> => {
    asked.push(`${kind || 'all'} ${page}`);
    return { rows: [{ id: `${kind}${page}`, name: `${kind || 'all'} pear of page ${page}` }], total: 200 };
  },
});

function List({ kind, by, org = '', onKind }: { kind: string; by: 'sourceKey' | 'narrowKey'; org?: string; onKind(kind: string): void }) {
  return (
    <>
      <button type="button" onClick={() => onKind('ripe')}>Only ripe</button>
      <a href="#kind=green&page=3">Green, page 3</a>
      <ObjectList<Pear, ListQueryState>
        listId="pears" label="Pears" object="pears" columns={COLUMNS} defaultColumns={['name']}
        source={sourceOf(kind)} {...{ [by]: JSON.stringify([org, kind]) }} getRowId={(row) => row.id} testId="pears"
      />
    </>
  );
}

// The ways in which the pages of the app hold such a choice.
const HOLDERS = {
  'one key of the address': function OneKey({ by }: { by: 'sourceKey' | 'narrowKey' }) {
    const [kind, setKind] = useHashParam('kind');
    return <List kind={kind} by={by} onKind={setKind} />;
  },
  'all keys of the address, read after the first render': function AllKeys({ by }: { by: 'sourceKey' | 'narrowKey' }) {
    const [params, write] = useHashParams(TABS);
    return <List kind={params?.kind?.[0] ?? ''} by={by} onKind={(kind) => write({ kind })} />;
  },
};

const shown = (text: string) => waitFor(() => expect(screen.getAllByText(text)).not.toHaveLength(0));
/** What the browser does for a link inside the page, and for Back and Forward: the address first, then the events. */
const arriveAt = (hash: string) => act(async () => {
  window.history.pushState(null, '', `/pears${hash}`);
  window.dispatchEvent(new PopStateEvent('popstate'));
  window.dispatchEvent(new HashChangeEvent('hashchange'));
});
const back = () => act(async () => {
  const gone = new Promise((resolve) => { window.addEventListener('hashchange', resolve, { once: true }); });
  window.history.back();
  await gone;
});
const forward = () => act(async () => {
  const gone = new Promise((resolve) => { window.addEventListener('hashchange', resolve, { once: true }); });
  window.history.forward();
  await gone;
});

beforeEach(() => {
  asked = [];
  window.localStorage.clear();
  window.history.replaceState(null, '', '/pears');
  useAuthStore.setState({ user: { id: 'u1', permissions: [] } as never, preferencesUnread: false });
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, error: null, organizationsLoaded: true, organizations: [{ id: 'org-1', name: 'One' }, { id: 'org-2', name: 'Two' }] } as never);
});
afterEach(() => { vi.restoreAllMocks(); });

describe.each(['sourceKey', 'narrowKey'] as const)('the page number beside a choice that the page holds (%s)', (by) => {
  describe.each(Object.entries(HOLDERS))('%s', (_name, Holder) => {
    it('a reload and a copied link show the page that the address names', async () => {
      window.history.replaceState(null, '', '/pears#kind=ripe&page=3');
      render(<Holder by={by} />);
      await shown('ripe pear of page 3');
      expect(window.location.hash).toContain('page=3');
      expect(asked.at(-1)).toBe('ripe 3');
    });

    it('a page that the server drew shows it as well', async () => {
      window.history.replaceState(null, '', '/pears#kind=ripe&page=3');
      const container = document.body.appendChild(document.createElement('div'));
      container.innerHTML = renderToString(<Holder by={by} />);
      render(<Holder by={by} />, { container, hydrate: true });
      await shown('ripe pear of page 3');
      expect(window.location.hash).toContain('page=3');
    });

    it('a link inside the page shows the page that it names', async () => {
      render(<Holder by={by} />);
      await shown('all pear of page 1');
      fireEvent.click(screen.getByText('Green, page 3'));
      await arriveAt('#kind=green&page=3');
      await shown('green pear of page 3');
      expect(window.location.hash).toContain('page=3');
    });

    it('Back and Forward show the pages that were left', async () => {
      window.history.replaceState(null, '', '/pears#kind=ripe&page=2');
      render(<Holder by={by} />);
      await shown('ripe pear of page 2');
      await arriveAt('#kind=green&page=3');
      await shown('green pear of page 3');
      await back();
      await shown('ripe pear of page 2');
      await forward();
      await shown('green pear of page 3');
    });

    it('a choice by hand starts at page 1, also right after Back, with one request', async () => {
      window.history.replaceState(null, '', '/pears#page=2');
      render(<Holder by={by} />);
      await shown('all pear of page 2');
      await arriveAt('#kind=green&page=3');
      await back();
      await shown('all pear of page 2');
      asked = [];
      fireEvent.click(screen.getByText('Only ripe'));
      await shown('ripe pear of page 1');
      expect(window.location.hash).toContain('kind=ripe');
      expect(window.location.hash).not.toContain('page=');
      expect(asked).toEqual(['ripe 1']);
    });
  });

  it('a choice that is not in the address starts at page 1', async () => {
    window.history.replaceState(null, '', '/pears#page=3');
    function Holder() {
      const [kind, setKind] = useState('');
      return <List kind={kind} by={by} onKind={setKind} />;
    }
    render(<Holder />);
    await shown('all pear of page 3');
    fireEvent.click(screen.getByText('Only ripe'));
    await shown('ripe pear of page 1');
    expect(window.location.hash).not.toContain('page=');
  });

  it('another organization in the header starts at page 1, also when the switch reads the address again', async () => {
    window.history.replaceState(null, '', '/pears#kind=ripe&page=3');
    function Holder() {
      const org = useOrgStore((state) => state.currentOrgId) ?? '';
      const [kind, setKind] = useHashParam('kind');
      return <List kind={kind} by={by} org={org} onKind={setKind} />;
    }
    render(<Holder />);
    await shown('ripe pear of page 3');
    await act(async () => {
      useOrgStore.setState({ currentOrgId: 'org-2' });
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await shown('ripe pear of page 1');
    expect(window.location.hash).not.toContain('page=');
  });

  it('the organization becoming known after a reload keeps the page', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizationsLoaded: false, organizations: [] } as never);
    window.history.replaceState(null, '', '/pears#kind=ripe&page=3');
    function Holder() {
      const org = useOrgStore((state) => state.currentOrgId) ?? '';
      const [kind, setKind] = useHashParam('kind');
      return <List kind={kind} by={by} org={org} onKind={setKind} />;
    }
    render(<Holder />);
    await act(async () => useOrgStore.setState({ currentOrgId: 'org-1', organizationsLoaded: true, organizations: [{ id: 'org-1', name: 'One' }] } as never));
    await shown('ripe pear of page 3');
    expect(window.location.hash).toContain('page=3');
  });
});

it('pages that take the page number out themselves go on to do so', async () => {
  window.history.replaceState(null, '', '/pears#page=3');
  function Holder() {
    const [kind] = useHashParam('kind');
    return <List kind={kind} by="narrowKey" onKind={(next) => setHashParams({ kind: next, page: '' })} />;
  }
  render(<Holder />);
  await shown('all pear of page 3');
  fireEvent.click(screen.getByText('Only ripe'));
  await shown('ripe pear of page 1');
});
