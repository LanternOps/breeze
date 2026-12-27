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
// The real list, with a button for a change it reports itself.
vi.mock('./ScriptList', async (importOriginal) => {
  const { default: ScriptList } = await importOriginal<typeof import('./ScriptList')>();
  return {
    default: (props: React.ComponentProps<typeof ScriptList>) => (
      <>
        <ScriptList {...props} />
        <button type="button" onClick={props.onChanged}>changed</button>
      </>
    ),
  };
});

import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth } from '../../stores/auth';
import ScriptsPage from './ScriptsPage';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const list = (...names: string[]) => async () => json({ data: names.map((name) => ({ id: name, name, language: 'bash', category: 'Other', osTypes: ['linux'] })) });
const fault = async () => json({ error: 'Internal Server Error' }, 500);
const offline = async () => { throw new TypeError('Failed to fetch'); };

let scripts: () => Promise<Response>;
const listReads = () => vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => String(url).startsWith('/scripts?')).length;

beforeEach(() => {
  vi.mocked(fetchWithAuth).mockReset().mockImplementation(async (url) => (
    String(url).startsWith('/scripts?') ? scripts() : json({ data: [] })
  ));
});

describe('ScriptsPage: scripts that could not be read', () => {
  it('the filter is in reach while the scripts are read', async () => {
    scripts = () => new Promise(() => {});
    render(<ScriptsPage />);
    expect(await screen.findByRole('textbox', { name: /search scripts/i })).toBeInTheDocument();
    expect(screen.getByTestId('scripts-heading')).toBeInTheDocument();
  });

  it.each([['a server fault', fault], ['a network error', offline]])(
    '%s stands in place of the list, with a Retry that reads it again', async (_name, failure) => {
      scripts = failure;
      render(<ScriptsPage />);
      const state = await screen.findByTestId('script-state-error');
      expect(state).toHaveTextContent('The list could not be loaded');
      expect(state).not.toHaveTextContent(/Internal Server Error|Failed to fetch/);
      expect(screen.getByTestId('scripts-heading')).toBeInTheDocument();
      // The filter stays in reach, as on the other lists.
      expect(screen.getByRole('textbox', { name: /search scripts/i })).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /create/i })).toBeNull();
      scripts = list('Clean up');
      await userEvent.click(screen.getByTestId('script-state-retry'));
      expect(await screen.findAllByText('Clean up')).not.toHaveLength(0);
      expect(screen.queryByTestId('script-state-error')).toBeNull();
      expect(document.activeElement).not.toBe(document.body);
    },
  );

  it('a refusal says that access is missing, without Retry', async () => {
    scripts = async () => json({ error: 'no' }, 403);
    render(<ScriptsPage />);
    expect(await screen.findByTestId('script-state-forbidden')).toHaveTextContent(/access/i);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByRole('link', { name: /create/i })).toBeNull();
  });

  it.each([['a server fault', fault], ['a network error', offline]])(
    'after %s of a refresh the scripts stay under a notice, whose Retry reads them again', async (_name, failure) => {
      scripts = list('Clean up');
      render(<ScriptsPage />);
      await screen.findAllByText('Clean up');
      scripts = failure;
      await userEvent.click(screen.getByText('changed'));
      const notice = await screen.findByTestId('scripts-stale');
      expect(screen.getAllByText('Clean up')[0]).toBeInTheDocument();
      scripts = list('Restart');
      await userEvent.click(within(notice).getByRole('button'));
      expect(await screen.findAllByText('Restart')).not.toHaveLength(0);
      expect(screen.queryByTestId('scripts-stale')).toBeNull();
      expect(listReads()).toBe(3);
    },
  );

  it('a refusal of a refresh takes the scripts off the screen', async () => {
    scripts = list('Clean up');
    render(<ScriptsPage />);
    await screen.findAllByText('Clean up');
    scripts = async () => json({}, 403);
    await userEvent.click(screen.getByText('changed'));
    await screen.findByTestId('script-state-forbidden');
    expect(screen.queryByText('Clean up')).toBeNull();
  });

  it('an ended session does not say that there are no scripts', async () => {
    scripts = async () => json({}, 401);
    render(<ScriptsPage />);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true }));
    expect(screen.queryByRole('link', { name: /create/i })).toBeNull();
    expect(screen.queryByTestId('script-state-error')).toBeNull();
  });

  it('says that there is nothing yet only when the server said so', async () => {
    scripts = list();
    render(<ScriptsPage />);
    await waitFor(() => expect(screen.getAllByRole('link', { name: /create/i })).toHaveLength(1));
    expect(screen.queryByTestId('script-state-error')).toBeNull();
  });
});
