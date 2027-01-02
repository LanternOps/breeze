import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { DECLARED_CONTROL_CATALOG } from '@breeze/shared';
import type { TrustPageDraft, TrustPageState } from '@/lib/api/trustPage';
import { expectAsks, expectClosesFreely, expectStays, pageAsks } from '@/lib/__tests__/windowAsks';
import TrustDeclarationsSection from './TrustDeclarationsSection';
import TrustPublishDialog from './TrustPublishDialog';

const api = vi.hoisted(() => ({ getTrustDeclarations: vi.fn(), declareTrustControl: vi.fn(), withdrawTrustDeclaration: vi.fn() }));
vi.mock('@/lib/api/trustPageDeclarations', () => api);
const publish = vi.hoisted(() => ({ publishTrustPage: vi.fn() }));
vi.mock('@/lib/api/trustPage', () => publish);
vi.mock('@/lib/api/orgDocuments', () => ({ listOrgDocuments: vi.fn(async () => [{ id: 'doc1', title: 'IR plan', supersededByDocumentId: null }]) }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

const orgFetch = vi.fn() as never;
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
beforeEach(() => vi.clearAllMocks());

describe('declare a control', () => {
  const active = {
    id: 'd1', controlId: 'incident_response_plan', statement: 'We keep a tested plan.', evidenceDocumentId: 'doc1',
    declaredByPartnerName: 'Northwind IT', declaredAt: '2026-10-01T00:00:00Z', expiresAt: '2099-10-01T00:00:00Z', supersededAt: null, withdrawnAt: null,
  };
  const open = async () => {
    fireEvent.click(await screen.findByTestId('trust-declare-incident_response_plan'));
    await screen.findByRole('option', { name: 'IR plan' });
  };
  const named = /incident response/i;
  const cancel = () => screen.getByTestId('trust-declare-cancel');
  const gone = () => expect(screen.queryByTestId('trust-declare-dialog')).toBeNull();
  const escape = () => fireEvent.keyDown(screen.getByRole('dialog', { name: named }), { key: 'Escape' });
  beforeEach(() => {
    api.getTrustDeclarations.mockResolvedValue({ catalog: DECLARED_CONTROL_CATALOG, active: [active], history: [], publishedDeclarationIds: [], publicationRevision: 7, partnerName: 'Northwind IT' });
    render(<TrustDeclarationsSection orgId="o1" orgFetch={orgFetch} canWrite onReload={async () => {}}
      state={{ page: { publicationRevision: 7, publishedAt: null } } as unknown as TrustPageState} />);
  });

  it.each([['Escape', escape], ['Cancel', () => fireEvent.click(cancel())]])('%s asks before a typed statement is lost, and closes an unchanged one', async (_way, leave) => {
    await open();
    leave();
    gone();
    await open();
    type('trust-declare-statement', 'We test the plan each spring.');
    expect(pageAsks()).toBe(true);
    leave();
    expect(screen.getByTestId('trust-declare-statement')).toHaveValue('We test the plan each spring.');
    await act(async () => { fireEvent.click(screen.getByTestId('settings-discard-confirm')); });
    gone();
    expect(pageAsks()).toBe(false);
  });

  it('asks for another document, not once the first one is chosen again', async () => {
    await open();
    type('trust-declare-evidence', '');
    expect(pageAsks()).toBe(true);
    type('trust-declare-evidence', 'doc1');
    expect(pageAsks()).toBe(false);
  });

  it('a saved statement is asked about no more', async () => {
    api.declareTrustControl.mockResolvedValue(new Response('{"data":{}}', { status: 201 }));
    await open();
    type('trust-declare-statement', 'We test the plan each spring.');
    fireEvent.click(screen.getByTestId('trust-declare-confirm'));
    await act(async () => { fireEvent.click(screen.getByTestId('trust-declare-submit')); });
    gone();
    expect(pageAsks()).toBe(false);
  });
});

it('publish: asks before the typed name is lost, and stays on the way', async () => {
  const onClose = vi.fn();
  const win = { named: 'Publish Trust Center page', onClose, cancel: () => screen.getByTestId('trust-publish-cancel') };
  publish.publishTrustPage.mockReturnValue(new Promise(() => {}));
  const show = (open: boolean) => (
    <TrustPublishDialog open={open} onClose={onClose} orgId="o1" orgFetch={orgFetch} searchIndexable={false} templateRevision={null}
      page={{ isPartnerHome: false, publicationRevision: 5, publicationAuthorizedBy: null } as unknown as TrustPageDraft} onPublished={() => {}} onStale={async () => {}} />
  );
  const view = render(show(true));
  expectClosesFreely(win);
  type('trust-publish-authorized-by', 'Sam Lee, CEO');
  await expectAsks(win);
  view.rerender(show(false));
  expect(pageAsks()).toBe(false);
  view.rerender(show(true));
  onClose.mockClear();
  type('trust-publish-authorized-by', 'Sam Lee, CEO');
  fireEvent.click(screen.getByTestId('trust-publish-authorized-checkbox'));
  fireEvent.click(screen.getByTestId('trust-publish-confirm'));
  expectStays(win);
});
