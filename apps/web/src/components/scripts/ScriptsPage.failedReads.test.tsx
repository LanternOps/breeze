import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }), hasPermission: () => true }));
vi.mock('./ScriptList', () => ({
  default: ({ scripts, onChanged }: { scripts: Array<{ id: string; name: string }>; onChanged: () => void }) => (
    <div data-testid="list">
      {scripts.map((script) => <p key={script.id}>{script.name}</p>)}
      <button type="button" onClick={onChanged}>changed</button>
    </div>
  ),
}));

import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth } from '../../stores/auth';
import ScriptsPage from './ScriptsPage';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const list = (...names: string[]) => async () => json({ data: names.map((name) => ({ id: name, name })) });
const fault = async () => json({}, 500);
const offline = async () => { throw new TypeError('Failed to fetch'); };

let scripts: () => Promise<Response>;
const listReads = () => vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => String(url).startsWith('/scripts?')).length;

beforeEach(() => {
  vi.mocked(fetchWithAuth).mockReset().mockImplementation(async (url) => (
    String(url).startsWith('/scripts?') ? scripts() : json({ data: [] })
  ));
});

describe('ScriptsPage: scripts that could not be read', () => {
  it.each([['a server fault', fault], ['a network error', offline]])(
    '%s stands in place of the list, with a Retry that reads it again', async (_name, failure) => {
      scripts = failure;
      render(<ScriptsPage />);
      expect(await screen.findByTestId('scripts-failed')).toHaveTextContent('Failed to fetch scripts');
      expect(screen.getByTestId('scripts-heading')).toBeInTheDocument();
      expect(screen.queryByTestId('list')).toBeNull();
      expect(screen.queryByRole('link', { name: /create/i })).toBeNull();
      scripts = list('Clean up');
      await userEvent.click(screen.getByTestId('scripts-failed-retry'));
      expect(await screen.findByText('Clean up')).toBeInTheDocument();
      expect(screen.queryByTestId('scripts-failed')).toBeNull();
      expect(document.activeElement).not.toBe(document.body);
    },
  );

  it('a refusal says that access is missing, without Retry', async () => {
    scripts = async () => json({ error: 'no' }, 403);
    render(<ScriptsPage />);
    expect(await screen.findByTestId('scripts-failed')).toHaveTextContent(/access/i);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByRole('link', { name: /create/i })).toBeNull();
  });

  it.each([['a server fault', fault], ['a network error', offline]])(
    'after %s of a refresh the scripts stay under a notice, whose Retry reads them again', async (_name, failure) => {
      scripts = list('Clean up');
      render(<ScriptsPage />);
      await screen.findByText('Clean up');
      scripts = failure;
      await userEvent.click(screen.getByText('changed'));
      const notice = await screen.findByTestId('scripts-stale');
      expect(screen.getByText('Clean up')).toBeInTheDocument();
      scripts = list('Restart');
      await userEvent.click(within(notice).getByRole('button'));
      expect(await screen.findByText('Restart')).toBeInTheDocument();
      expect(screen.queryByTestId('scripts-stale')).toBeNull();
      expect(listReads()).toBe(3);
    },
  );

  it('a refusal of a refresh takes the scripts off the screen', async () => {
    scripts = list('Clean up');
    render(<ScriptsPage />);
    await screen.findByText('Clean up');
    scripts = async () => json({}, 403);
    await userEvent.click(screen.getByText('changed'));
    await screen.findByTestId('scripts-failed');
    expect(screen.queryByText('Clean up')).toBeNull();
  });

  it('an ended session does not say that there are no scripts', async () => {
    scripts = async () => json({}, 401);
    render(<ScriptsPage />);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true }));
    expect(screen.queryByRole('link', { name: /create/i })).toBeNull();
    expect(screen.queryByTestId('scripts-failed')).toBeNull();
  });

  it('says that there is nothing yet only when the server said so', async () => {
    scripts = list();
    render(<ScriptsPage />);
    await waitFor(() => expect(screen.getAllByRole('link', { name: /create/i })).toHaveLength(1));
    expect(screen.queryByTestId('scripts-failed')).toBeNull();
  });
});
