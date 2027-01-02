import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AI_AGENT_RUN_STATUSES, AI_OPERATOR_TASK_STATES, INVOICE_STATUSES, type WispEntityKind, type WispThreadLink } from '@breeze/shared';
import { i18n, loadLocale } from '@/lib/i18n';
import { wispLinkStatusLabel } from './wispLinkStatus';

const h = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: h.fetchWithAuth,
  useAuthStore: (sel: (s: { user: unknown }) => unknown) => sel({ user: null }),
}));

import WispEntityPicker from './WispEntityPicker';
import WispLinkPill from './WispLinkPill';

const german = async () => {
  await loadLocale('de-DE');
  await act(async () => { await i18n.changeLanguage('de-DE'); });
};
afterEach(async () => { await act(async () => { await i18n.changeLanguage('en'); }); });

const t = (key: string) => String(i18n.t(key));

/** Every status the server can send for a kind: the enums of the database. */
const STATUSES: Record<Exclude<WispEntityKind, 'site'>, readonly string[]> = {
  ticket: ['new', 'open', 'pending', 'on_hold', 'resolved', 'closed'],
  quote: ['draft', 'sent', 'viewed', 'accepted', 'declined', 'expired', 'converted', 'superseded'],
  invoice: INVOICE_STATUSES,
  contract: ['draft', 'active', 'paused', 'cancelled', 'expired'],
  device: ['online', 'offline', 'maintenance', 'decommissioned', 'quarantined', 'updating', 'pending'],
  organization: ['active', 'suspended', 'trial', 'churned', 'offboarding', 'merging', 'archived', 'purging'],
  alert: ['active', 'acknowledged', 'resolved', 'suppressed', 'dismissed'],
  run: AI_AGENT_RUN_STATUSES,
  task: AI_OPERATOR_TASK_STATES,
  user: ['active', 'invited', 'disabled'],
};

describe('the status of an item that Wisp can be linked to', () => {
  it.each(Object.entries(STATUSES) as [WispEntityKind, readonly string[]][])('%s: every status has a word', (kind, statuses) => {
    for (const status of statuses) {
      const word = wispLinkStatusLabel(t, kind, status);
      expect(word, status).not.toBe(status);
      expect(word, status).not.toContain('.');
    }
  });

  it('a status that this version does not know stays as it came', () => {
    expect(wispLinkStatusLabel(t, 'ticket', 'brand_new_state')).toBe('brand_new_state');
    expect(wispLinkStatusLabel(t, 'ticket', null)).toBeNull();
  });

  it('the list to choose from says it in German', async () => {
    h.fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: [
      { id: 't1', orgId: 'org-a', internalNumber: 7, subject: 'Printer jam', status: 'open' },
      { id: 't2', orgId: 'org-a', internalNumber: 8, subject: 'VPN down', status: 'closed' },
    ] }) });
    await german();
    render(<WispEntityPicker open threadId="th-1" linkedKeys={new Set()} onClose={vi.fn()} onLinked={vi.fn()} />);
    expect(await screen.findByTestId('wisp-picker-row-ticket-t1')).toHaveTextContent('#7 Printer jamOffen');
    expect(screen.getByTestId('wisp-picker-row-ticket-t2')).toHaveTextContent('#8 VPN downGeschlossen');
  });

  it('the chip of a linked item says it in German', async () => {
    await german();
    const link: WispThreadLink = {
      id: 'l1', ref: { kind: 'ticket', id: 't1', orgId: 'o1' }, label: 'Printer', href: '/tickets/t1', status: 'on_hold',
      source: 'user_pin', lastTouchedAt: new Date().toISOString(), createdAt: new Date().toISOString(),
    };
    render(<WispLinkPill link={link} threadId="th1" />);
    expect(screen.getByTestId('wisp-link-chip-l1')).toHaveTextContent('In der Warteschleife');
  });
});
