import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GraphResponse } from '@breeze/shared';
import TopologyExplorer from './TopologyExplorer';
import { topologySettingsFixture, SITE } from './topologyFixtures';
import { groupedGraphFixture } from './groupedGraphFixture';
import { fetchWithAuth } from '../../stores/auth';
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('./TopologyCanvas', () => ({ default: (props: { fitKey: string }) => <div data-testid="topology-canvas" data-fit={props.fitKey} /> }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

/** One read of a large site: `drawn` of its devices, and `rest` that it does not hold. */
const part = (drawn: number, rest: number, omitted: number, frontier: GraphResponse['frontier'] = rest ? [{ token: `after-${rest}`, label: 'More devices', memberCount: rest }] : []) => {
  const graph = groupedGraphFixture([{ prefix: '10.1.2.0/24', members: drawn, declaration: null }]);
  return { ...graph, frontier, counts: { ...graph.counts, omittedNodes: omitted } } as GraphResponse;
};
let parts: Record<string, GraphResponse>;
let search: { total: number; nodes: GraphResponse['nodes'] };
beforeEach(() => {
  window.location.hash = '#topology';
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => {
    const path = String(url), token = /\/expansions\/([^?]+)/.exec(path)?.[1];
    if (/\/nodes\?/.test(path)) return new Response(JSON.stringify({ siteId: SITE, graphRevision: '1', total: search.total, nodes: search.nodes, cursor: null }));
    return new Response(JSON.stringify(parts[token ?? 'base']));
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.location.hash = ''; });
const open = async () => { render(<TopologyExplorer siteId={SITE} siteName="Main Office" settings={topologySettingsFixture()} />); await screen.findByTestId('topology-site-header'); };
const header = () => screen.getByTestId('topology-site-header');

it('says how many of all devices a part shows, and names the way to the others and back', async () => {
  parts = { base: part(5, 3, 3), 'after-3': part(3, 0, 6) };
  await open();
  expect(header()).toHaveTextContent('5 of 8 devices');
  const others = screen.getByRole('button', { name: 'Show the other 3' });
  expect(screen.queryByText(/More devices/)).toBeNull();
  others.focus(); fireEvent.click(others);
  await waitFor(() => expect(header()).toHaveTextContent('3 of 8 devices'));
  const back = screen.getByRole('button', { name: 'Back to the first part' });
  expect(back).toHaveFocus();
  expect(screen.queryByRole('button', { name: 'Collapse group' })).toBeNull();
  fireEvent.click(back);
  await waitFor(() => expect(header()).toHaveTextContent('5 of 8 devices'));
  expect(screen.queryByRole('button', { name: 'Back to the first part' })).toBeNull();
});

it('counts the devices of networks that are not drawn, so a switch does not change the size of the site', async () => {
  const graph = groupedGraphFixture([{ prefix: '10.1.2.0/24', members: 5, declaration: 'declared' }, { prefix: '10.9.9.0/24', members: 4, declaration: 'undeclared' }]);
  parts = { base: { ...graph, frontier: [{ token: 'after-3', label: 'More devices', memberCount: 3 }], counts: { ...graph.counts, omittedNodes: 3 } } as GraphResponse };
  await open();
  expect(header()).toHaveTextContent('5 of 12 devices');
});

it('a failed search takes its message with it when the field is emptied', async () => {
  parts = { base: part(5, 0, 0) };
  await open();
  const answers = vi.mocked(fetchWithAuth).getMockImplementation()!;
  vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => /\/nodes\?/.test(String(url)) ? new Response('{}', { status: 500 }) : answers(url, init));
  fireEvent.change(screen.getByTestId('topology-search'), { target: { value: 'host' } });
  await screen.findByRole('alert');
  fireEvent.change(screen.getByTestId('topology-search'), { target: { value: '' } });
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});

it('does not promise all the others when they do not fit in one part', async () => {
  parts = { base: part(4, 9, 9), 'after-9': part(4, 5, 9), 'after-5': part(4, 1, 9), 'after-1': part(1, 0, 12) };
  await open();
  expect(header()).toHaveTextContent('4 of 13 devices');
  fireEvent.click(screen.getByRole('button', { name: 'Show more of the other 9' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Show more of the other 5' })).toBeInTheDocument());
  expect(header()).toHaveTextContent('4 of 13 devices');
  fireEvent.click(screen.getByRole('button', { name: 'Show more of the other 5' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Show the other 1' }));
  await waitFor(() => expect(header()).toHaveTextContent('1 of 13 devices'));
  expect(screen.getByRole('button', { name: 'Back to the first part' })).toBeInTheDocument();
});

it('names the devices of a whole map as before, and leaves the other ways on as the server names them', async () => {
  parts = { base: part(5, 0, 0, [{ token: 'edges', label: 'More connections in this projection', memberCount: 7 }]), edges: part(5, 0, 0) };
  await open();
  expect(header()).toHaveTextContent('5 devices');
  expect(header()).not.toHaveTextContent(' of ');
  fireEvent.click(screen.getByRole('button', { name: 'More connections in this projection (7)' }));
  expect(await screen.findByRole('button', { name: 'Collapse group' })).toBeInTheDocument();
});

it('says that a search found more than it lists', async () => {
  parts = { base: part(5, 0, 0) };
  search = { total: 412, nodes: parts.base!.nodes.slice(0, 2) };
  await open();
  fireEvent.change(screen.getByTestId('topology-search'), { target: { value: 'host' } });
  await waitFor(() => expect(screen.getByTestId('topology-search-count')).toHaveTextContent('2 of 412 results. Type more to find the others.'));
  search = { total: 2, nodes: parts.base!.nodes.slice(0, 2) };
  fireEvent.change(screen.getByTestId('topology-search'), { target: { value: 'host-1' } });
  await waitFor(() => expect(screen.getByTestId('topology-search-count')).toBeEmptyDOMElement());
});

it('keeps the number of all devices and the way back when a further part is followed by its connections', async () => {
  parts = { base: part(5, 3, 3), 'after-3': part(3, 0, 6, [{ token: 'edges', label: 'More connections in this projection', memberCount: 7 }]), edges: part(3, 0, 6) };
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'Show the other 3' }));
  fireEvent.click(await screen.findByRole('button', { name: 'More connections in this projection (7)' }));
  await waitFor(() => expect(screen.queryByTestId('topology-frontier')).toBeNull());
  expect(header()).toHaveTextContent('3 of 8 devices');
  expect(screen.getByRole('button', { name: 'Back to the first part' })).toBeInTheDocument();
});

it('leaves the focus where the person has gone while the other devices were read', async () => {
  parts = { base: part(5, 3, 3), 'after-3': part(3, 0, 6) };
  await open();
  const others = screen.getByRole('button', { name: 'Show the other 3' });
  others.focus(); fireEvent.click(others);
  screen.getByTestId('topology-search').focus();
  await waitFor(() => expect(header()).toHaveTextContent('3 of 8 devices'));
  expect(screen.getByTestId('topology-search')).toHaveFocus();
});

/** The same read from a server that also says how many devices the site has. */
const counted = (graph: GraphResponse, totalDevices: number) => ({ ...graph, counts: { ...graph.counts, totalDevices } }) as GraphResponse;

it('counts only devices when the server says how many there are: networks and gateways are left out too', async () => {
  parts = { base: counted(part(5, 4, 4), 6), 'after-4': counted(part(1, 0, 8), 6) };
  await open();
  expect(header()).toHaveTextContent('5 of 6 devices');
  fireEvent.click(screen.getByRole('button', { name: 'Show the other 4' }));
  await waitFor(() => expect(header()).toHaveTextContent('1 of 6 devices'));
});

it('a read that leaves out only networks holds every device, and the way back from the next part is still named', async () => {
  parts = { base: counted(part(5, 2, 2), 5), 'after-2': counted(part(1, 0, 5), 5) };
  await open();
  expect(header()).toHaveTextContent('5 devices');
  expect(header()).not.toHaveTextContent(' of ');
  fireEvent.click(screen.getByRole('button', { name: 'Show the other 2' }));
  expect(await screen.findByRole('button', { name: 'Back to the first part' })).toBeInTheDocument();
});

it('the switch for other networks does not change the number of all devices', async () => {
  const graph = groupedGraphFixture([{ prefix: '10.1.2.0/24', members: 5, declaration: 'declared' }, { prefix: '10.9.9.0/24', members: 4, declaration: 'undeclared' }]);
  parts = { base: counted({ ...graph, frontier: [{ token: 'after-3', label: 'More devices', memberCount: 3 }], counts: { ...graph.counts, omittedNodes: 3 } } as GraphResponse, 11) };
  await open();
  expect(header()).toHaveTextContent('5 of 11 devices');
  fireEvent.click(screen.getByTestId('topology-show-other-networks'));
  await waitFor(() => expect(header()).toHaveTextContent('9 of 11 devices'));
});

it('keeps the number of all devices and the way back until the first part is there, also when its read fails', async () => {
  parts = { base: part(5, 3, 3), 'after-3': part(3, 0, 6) };
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'Show the other 3' }));
  const back = await screen.findByRole('button', { name: 'Back to the first part' });
  const answers = vi.mocked(fetchWithAuth).getMockImplementation()!;
  vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => /\/graph\?/.test(String(url)) ? new Response('{}', { status: 500 }) : answers(url, init));
  const fitted = screen.getByTestId('topology-canvas').dataset.fit;
  back.focus(); fireEvent.click(back);
  expect(header()).toHaveTextContent('3 of 8 devices');
  await screen.findByRole('alert');
  // The same part is drawn: moving one of its devices must not fit the map anew.
  expect(screen.getByTestId('topology-canvas').dataset.fit).toBe(fitted);
  expect(header()).toHaveTextContent('3 of 8 devices');
  expect(screen.getByRole('button', { name: 'Back to the first part' })).toHaveFocus();

  vi.mocked(fetchWithAuth).mockImplementation(answers);
  fireEvent.click(screen.getByRole('button', { name: 'Back to the first part' }));
  await waitFor(() => expect(header()).toHaveTextContent('5 of 8 devices'));
  expect(screen.queryByRole('button', { name: 'Back to the first part' })).toBeNull();
  // The button that was pressed is gone: the focus stays in its bar.
  expect(screen.getByRole('button', { name: 'Show the other 3' })).toHaveFocus();
});

it('says that a search found nothing, and only when its read has ended well', async () => {
  parts = { base: part(5, 0, 0) };
  search = { total: 0, nodes: [] };
  await open();
  const answers = vi.mocked(fetchWithAuth).getMockImplementation()!;
  let answer!: () => void;
  const held = new Promise<void>((resolve) => { answer = resolve; });
  vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => { if (/\/nodes\?/.test(String(url))) await held; return answers(url, init); });
  const type = (value: string) => fireEvent.change(screen.getByTestId('topology-search'), { target: { value } });
  const asked = (q: string) => vi.mocked(fetchWithAuth).mock.calls.some(([url]) => String(url).includes(`q=${q}&`));
  type('nobody');
  const line = screen.getByTestId('topology-search-count');
  expect(line).toHaveAttribute('role', 'status');
  await waitFor(() => expect(asked('nobody')).toBe(true));
  expect(line).toBeEmptyDOMElement();
  answer();
  await waitFor(() => expect(line).toHaveTextContent('Nothing found.'));
  // The next words are not searched for yet, so nothing is known about them.
  vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => /\/nodes\?/.test(String(url)) ? new Response('{}', { status: 500 }) : answers(url, init));
  type('nobody-2');
  expect(line).toBeEmptyDOMElement();
  await screen.findByRole('alert');
  expect(line).toBeEmptyDOMElement();
  type('  ');
  expect(screen.getByTestId('topology-search-count')).toBeEmptyDOMElement();
});
