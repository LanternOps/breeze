import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@/lib/i18n';
import ContactPortalReadFailed from './ContactPortalReadFailed';
import { useContactPortalAccess } from './contactPortalAccess';

const fetchWithAuth = vi.hoisted(() => vi.fn<(path: string) => Promise<Response>>());
vi.mock('../../stores/auth', () => ({ fetchWithAuth, registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** As the Contacts card shows it: the line above the list, the column in it. */
function Host() {
  const portal = useContactPortalAccess('org-1');
  return (
    <div data-testid="host">
      <ContactPortalReadFailed portal={portal} />
      {portal.available && <p data-testid="portal-column">Portal</p>}
    </div>
  );
}

let logins: () => Promise<Response>;
beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation((path) => (path.endsWith('/portal-users') ? logins() : Promise.resolve(json({ data: [] }))));
});

describe('ContactPortalReadFailed', () => {
  it.each([
    ['500', async () => json({ error: 'boom' }, 500)],
    ['no JSON', async () => new Response('<!doctype html>', { status: 200 })],
    ['no answer', () => Promise.reject(new Error('network down'))],
  ])('%s: one line, which stays through a second failure and goes with the repair', async (_name, fault) => {
    logins = fault;
    render(<Host />);
    const notice = await screen.findByTestId('org-contacts-portal-error');
    expect(notice).toHaveTextContent('Which contacts have portal access could not be read, so it cannot be given here now.');
    const retry = screen.getByRole('button', { name: 'Retry' });
    const reads = () => fetchWithAuth.mock.calls.filter(([path]) => path.endsWith('/portal-users')).length;
    await userEvent.dblClick(retry);
    await waitFor(() => expect(retry).not.toHaveAttribute('aria-disabled'));
    expect(retry).toHaveFocus();
    expect(reads()).toBeLessThanOrEqual(3);

    logins = async () => json({ data: [] });
    await userEvent.click(retry);
    await screen.findByTestId('portal-column');
    expect(screen.queryByTestId('org-contacts-portal-error')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('host')).toContainElement(document.activeElement as HTMLElement));
  });

  it.each([401, 403, 404])('a refusal (%s) says nothing: the portal is not for this person', async (status) => {
    logins = async () => json({ error: 'no' }, status);
    render(<Host />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByTestId('host')).toBeEmptyDOMElement();
  });
});
