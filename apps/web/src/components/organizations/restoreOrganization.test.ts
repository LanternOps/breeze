import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import '@/lib/i18n';
import { showToast } from '@/components/shared/Toast';
import { restoreOrganization } from './restoreOrganization';

vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

const ORG = { id: 'org-1', name: 'Acme Dental' };
const answer = (body: unknown, status = 200) => async () =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const restore = (send: () => Promise<Response>) => restoreOrganization(ORG, send, i18next.getFixedT('en', 'organizations'));

describe('restoreOrganization', () => {
  beforeEach(() => vi.mocked(showToast).mockReset());

  it('says everything about one restore in one message', async () => {
    const body = { status: 'suspended', recreateRequired: ['First thing', 'Second thing'], erasureWithdrawn: true };
    expect(await restore(answer(body))).toEqual({ outcome: 'restored', status: 'suspended' });
    expect(showToast).toHaveBeenCalledTimes(1);
    const { message, type } = vi.mocked(showToast).mock.calls[0]![0];
    expect(type).toBe('warning');
    expect(message).toMatch(/^Acme Dental restored — status: Suspended\. Before it's fully usable again: First thing; Second thing It was suspended before/);
    expect(message).toMatch(/A permanent deletion of this organization was confirmed/);
  });

  it('takes an answer without the list of what is left to do', async () => {
    expect(await restore(answer({ status: 'active' }))).toEqual({ outcome: 'restored', status: 'active' });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Acme Dental restored — status: Active.' }));
  });

  it('shows the reason of a refusal that came with status 200', async () => {
    expect(await restore(answer({ success: false, error: 'It is not archived' }))).toEqual({ outcome: 'refused' });
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'It is not archived' }));
  });

  it('does not claim a result for an answer that names no status', async () => {
    expect(await restore(answer({ ok: true }))).toEqual({ outcome: 'unknown' });
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('not known') }));
  });
});
