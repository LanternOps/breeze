/** "Manage patches" opens the patches of the organization of the device (#14905): that page follows the header. */
import '@/lib/i18n';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RecordOrgProvider } from '@/hooks/useRecordOrg';
import { navigateTo } from '@/lib/navigation';
import { useOrgStore } from '@/stores/orgStore';
import DevicePatchStatusTab from './DevicePatchStatusTab';

vi.mock('@/lib/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navigation')>()),
  navigateTo: vi.fn(async () => 'soft'),
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', async (importOriginal) => ({ ...(await importOriginal<typeof import('../shared/Toast')>()), showToast }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(async () => new Response(JSON.stringify({ data: { compliancePercent: 100, pending: [], installed: [] } }), { status: 200 })),
}));

const ALPHA = '00000000-0000-4000-8000-000000000900';
const BETA = '00000000-0000-4000-8000-000000000901';
const header = (currentOrgId: string | null) => useOrgStore.setState({
  currentOrgId, allOrgs: currentOrgId === null, organizations: [{ id: ALPHA, name: 'Alpha Org' }, { id: BETA, name: 'Beta Org' }],
} as never);
const show = async (recordOrg?: string) => {
  render(<RecordOrgProvider value={recordOrg}><DevicePatchStatusTab deviceId="dev-1" osType="windows" /></RecordOrgProvider>);
  return screen.findByRole('link', { name: /manage patches/i });
};
/** True when the browser is left to follow the link itself. */
const click = async (link: HTMLElement, init?: MouseEventInit) => {
  let followed = false;
  const last = (event: Event) => { followed = !event.defaultPrevented; event.preventDefault(); };
  window.addEventListener('click', last, { once: true });
  await act(async () => { fireEvent.click(link, init); });
  return followed;
};

beforeEach(() => {
  vi.mocked(navigateTo).mockClear();
  showToast.mockClear();
  header(ALPHA);
});

describe('Manage patches on the device of another organization', () => {
  it.each([['another organization', ALPHA], ['every organization', null]])('with %s in the header, switches to that of the device first and says so', async (_what, current) => {
    header(current);
    expect(await click(await show(BETA))).toBe(false);
    expect(useOrgStore.getState().currentOrgId).toBe(BETA);
    expect(navigateTo).toHaveBeenCalledWith('/patches', expect.anything());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'Switched to Beta Org' }));
  });

  it('switches nothing when the header stands on it already', async () => {
    await click(await show(ALPHA));
    expect(navigateTo).toHaveBeenCalledWith('/patches');
    expect(showToast).not.toHaveBeenCalled();
  });

  it('leaves a click for a new tab, and a tab outside of a record, to the browser', async () => {
    expect(await click(await show(BETA), { ctrlKey: true })).toBe(true);
    document.body.innerHTML = '';
    expect(await click(await show())).toBe(true);
    expect(useOrgStore.getState().currentOrgId).toBe(ALPHA);
    expect(navigateTo).not.toHaveBeenCalled();
  });
});
