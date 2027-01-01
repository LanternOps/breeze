/**
 * For the tests of the lists of script runs. A test file mocks `ListCards` to
 * draw nothing: jsdom applies no CSS, so each row would be there twice.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { expect, type Mock } from 'vitest';
import { useAuthStore } from '../../stores/auth';
import ScriptExecutionsPage from './ScriptExecutionsPage';

export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Signs a technician in, who may read scripts and, unless told otherwise, run them. */
export function signIn(actions: string[] = ['read', 'execute']): void {
  useAuthStore.setState({
    user: { id: 'u1', permissions: actions.map((action) => ({ resource: 'scripts', action })) }, preferencesUnread: false,
  } as never);
}

export const rows = (): HTMLElement[] => [...screen.getByRole('table').querySelectorAll<HTMLElement>('tbody tr')];
export const rowIds = (): string[] => rows().map((row) => row.dataset.testid!.replace(/^.*-table-row-/, ''));
export const row = (id: string): HTMLElement => screen.getByTestId(new RegExp(`-table-row-${id}$`));
/** Resolves with the row once the list was read. */
export const findRow = (id: string): Promise<HTMLElement> => screen.findByTestId(new RegExp(`-table-row-${id}$`));

/** The entries of the row's menu; none when the row has no menu. */
export function menuOf(id: string): HTMLElement[] {
  const button = within(row(id)).queryByRole('button', { name: /^Actions for/ });
  if (!button) return [];
  if (!screen.queryByRole('menu')) fireEvent.click(button);
  return within(screen.getByRole('menu')).getAllByRole('menuitem');
}
/** An action answers a moment after it was chosen; with its window open this resolves. */
export async function choose(id: string, name: string): Promise<void> {
  const entry = menuOf(id).find((item) => item.textContent?.startsWith(name));
  if (!entry) throw new Error(`the menu of ${id} has no "${name}"`);
  await act(async () => { fireEvent.click(entry); });
}
export const openDetails = (id: string): Promise<void> => act(async () => {
  fireEvent.click(within(row(id)).getByRole('button', { name: /^View details/ }));
});
export const sortBy = (column: string): void => {
  fireEvent.click(within(screen.getByRole('table')).getByRole('button', { name: new RegExp(column) }));
};

/** The page of one script with these runs on its one page. */
export async function showScriptRuns(fetchMock: Mock, runs: Array<{ id: string }>, total = runs.length): Promise<void> {
  fetchMock.mockImplementation(async (input: string) => {
    const url = String(input);
    if (url.startsWith('/scripts/s1/executions?')) return json({ data: runs, pagination: { total } });
    if (url === '/scripts/s1') return json({ id: 's1', name: 'Disk Cleanup', language: 'bash', category: 'Care', osTypes: ['linux'], status: 'active', orgId: 'o1' });
    const record = runs.find((run) => url === `/scripts/executions/${run.id}`);
    if (record) return json({ scriptId: 's1', ...record });
    if (url.endsWith('/cancel')) return json({ success: true });
    return json({ data: [] });
  });
  render(<ScriptExecutionsPage scriptId="s1" />);
  await screen.findByTestId('script-runs-search');
  await expect.poll(() => screen.queryByTestId('script-runs-state-loading')).toBeNull();
}
