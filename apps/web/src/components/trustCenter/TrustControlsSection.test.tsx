// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { applyLocale } from '@/lib/i18n';
const api = vi.hoisted(() => ({ updateTrustPage: vi.fn(), getTrustPage: vi.fn() }));
const toast = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('@/components/shared/Toast', () => toast);
vi.mock('@/lib/api/trustPage', () => api);
import TrustControlsSection from './TrustControlsSection';

const page = (over: Record<string, unknown> = {}) => ({
  id: 'pg', orgId: 'o1', isPartnerHome: false, publishedAt: null, publicationRevision: 3, searchIndexable: false,
  showPercentages: false, showDeviceCount: false, showManagedBy: true, securityContactEmail: null, websiteUrl: null,
  introHtml: null, hiddenControlIds: [], publicationAuthorizedBy: null, publicationAuthorizedAt: null, lastEvaluatedAt: null, ...over,
});
/** Mirror of the API's GET effective block: page value when set, else the built-in default. */
const effectiveOf = (pg: Record<string, unknown>) => {
  const d: Record<string, unknown> = { introHtml: null, searchIndexable: false, showPercentages: false, showDeviceCount: false, showManagedBy: true, showHistory: false, hiddenControlIds: [], frameworkView: ['nist_csf_2'] };
  const values: Record<string, unknown> = {}; const sources: Record<string, string> = {};
  for (const k of Object.keys(d)) { const v = pg[k]; values[k] = v ?? d[k]; sources[k] = v == null ? 'default' : 'page'; }
  if (values.introHtml === '') values.introHtml = null;
  return { values, sources };
};
const state = (over: Record<string, unknown> = {}, effectiveOver: Record<string, unknown> = {}) => {
  const pg = page(over);
  const effective = effectiveOf(pg);
  return {
    page: pg, publicPath: '/p', badgePath: '/b',
    slugs: { partnerSlug: 'a', orgSlug: 'b', valid: true, problems: [] }, canPublish: { allowed: true, reason: null },
    effective: { ...effective, values: { ...effective.values, ...effectiveOver } },
  };
};
const def = (id: string, category: string, rank: number, title: string) => ({ id, category, title, description: `${title} d`, source: 'telemetry', metric: 'coverage_pct', unit: 'devices', insurerRank: rank, frameworkRefs: [{ framework: 'cis_v8', ref: '10.1' }] });
const asm = (id: string, category: string, status: string, percent: number | null) => ({ id, category, source: 'telemetry', unit: 'devices', status, reason: null, percent, assessed: 9, eligible: 10, evidenceAsOf: null, frameworkRefs: [] });
const controls = {
  catalog: [def('edr_coverage', 'endpoint_protection', 1, 'EDR coverage'), def('disk_encryption', 'data_protection', 2, 'Disk encryption')],
  assessments: [asm('edr_coverage', 'endpoint_protection', 'met', 92), asm('disk_encryption', 'data_protection', 'attention', 71)],
  evaluatedAt: new Date().toISOString(), deviceCount: 10,
};
const ok = () => new Response(JSON.stringify({ data: {} }), { status: 200 });
const orgFetch = vi.fn() as never;
const onReloadControls = vi.fn(async () => {});
const mount = (over: { canWrite?: boolean; pageOver?: Record<string, unknown>; effectiveOver?: Record<string, unknown> } = {}) => {
  const onReload = vi.fn(async () => {});
  render(<TrustControlsSection orgId="o1" orgFetch={orgFetch} state={state(over.pageOver, over.effectiveOver) as never} controls={controls as never} canWrite={over.canWrite ?? true} onReload={onReload} onReloadControls={onReloadControls} />);
  return onReload;
};

describe('TrustControlsSection', () => {
  beforeEach(() => { vi.clearAllMocks(); api.updateTrustPage.mockResolvedValue(ok()); });
  it('renders a pill, percent and assessed count per control', () => {
    mount();
    expect(screen.getByTestId('trust-control-pill-edr_coverage')).toHaveTextContent(/Met/);
    expect(screen.getByTestId('trust-control-pill-disk_encryption')).toBeInTheDocument();
    expect(screen.getByTestId('trust-control-row-edr_coverage')).toHaveTextContent('92%');
    expect(screen.getByTestId('trust-control-row-edr_coverage')).toHaveTextContent('9 of 10 assessed');
    expect(screen.getByTestId('trust-control-row-edr_coverage')).toHaveTextContent('CIS v8');
  });
  it('says the status in the language of the person', async () => {
    await act(async () => { await applyLocale('de-DE'); });
    try {
      mount();
      expect(screen.getByTestId('trust-control-pill-edr_coverage')).toHaveTextContent('Erfüllt');
      expect(screen.getByTestId('trust-control-pill-disk_encryption')).toHaveTextContent('Handlungsbedarf');
    } finally {
      await act(async () => { await applyLocale('en'); });
    }
  });
  it('hiding a control sends the updated hiddenControlIds, then reloads', async () => {
    const onReload = mount();
    fireEvent.click(screen.getByTestId('trust-control-switch-edr_coverage'));
    await waitFor(() => expect(api.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', { hiddenControlIds: ['edr_coverage'], expectedRevision: 3 }));
    await waitFor(() => expect(onReload).toHaveBeenCalled());
  });
  it('showing a hidden control removes it from hiddenControlIds', async () => {
    mount({ pageOver: { hiddenControlIds: ['edr_coverage', 'disk_encryption'] } });
    fireEvent.click(screen.getByTestId('trust-control-switch-edr_coverage'));
    await waitFor(() => expect(api.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', { hiddenControlIds: ['disk_encryption'], expectedRevision: 3 }));
  });
  it('W2: an inherited (null) page value displays the EFFECTIVE value', () => {
    mount({ pageOver: { showPercentages: null, hiddenControlIds: null }, effectiveOver: { showPercentages: true, hiddenControlIds: ['disk_encryption'] } });
    expect(screen.getByTestId('trust-toggle-showPercentages')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('trust-control-switch-disk_encryption')).toHaveAttribute('aria-checked', 'false');
  });
  it('W2: toggling an inherited value writes an explicit page value', async () => {
    mount({ pageOver: { showPercentages: null }, effectiveOver: { showPercentages: true } });
    fireEvent.click(screen.getByTestId('trust-toggle-showPercentages'));
    await waitFor(() => expect(api.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', { showPercentages: false, expectedRevision: 3 }));
  });
  it('toggling percentages sends showPercentages: true', async () => {
    mount();
    fireEvent.click(screen.getByTestId('trust-toggle-showPercentages'));
    await waitFor(() => expect(api.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', { showPercentages: true, expectedRevision: 3 }));
  });
  it('reverts the optimistic toggle when the save fails', async () => {
    api.updateTrustPage.mockResolvedValue(new Response(JSON.stringify({ error: 'boom' }), { status: 500 }));
    const onReload = mount();
    const sw = screen.getByTestId('trust-toggle-showDeviceCount');
    fireEvent.click(sw);
    await waitFor(() => expect(api.updateTrustPage).toHaveBeenCalled());
    await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'false'));
    expect(onReload).not.toHaveBeenCalled();
  });
  it('shows the republish banner only when published', () => {
    mount({ pageOver: { publishedAt: '2026-10-01T00:00:00Z' } });
    expect(screen.getByTestId('trust-controls-published-banner')).toHaveTextContent('Changes apply to the public page when you publish again.');
  });
  it('has no banner when unpublished, and disables everything without write', () => {
    mount({ canWrite: false });
    expect(screen.queryByTestId('trust-controls-published-banner')).toBeNull();
    expect(screen.getByTestId('trust-control-switch-edr_coverage')).toBeDisabled();
    expect(screen.getByTestId('trust-toggle-searchIndexable')).toBeDisabled();
  });

  describe('W02g inheritance', () => {
    const mountWithSources = (sources: Record<string, string>, pageOver: Record<string, unknown> = {}, canWrite = true) => {
      const onReload = vi.fn(async () => {});
      const s = state(pageOver);
      s.effective = { ...s.effective, sources: { ...s.effective.sources, ...sources } };
      render(<TrustControlsSection orgId="o1" orgFetch={orgFetch} state={s as never} controls={controls as never} canWrite={canWrite} onReload={onReload} onReloadControls={onReloadControls} />);
      return onReload;
    };

    it('each toggle and the hidden-controls list badge where its value comes from (effective.sources)', () => {
      mountWithSources({ showManagedBy: 'template', showPercentages: 'default', showDeviceCount: 'page', hiddenControlIds: 'template' }, { showManagedBy: null, showPercentages: null });
      expect(screen.getByTestId('trust-inheritance-showManagedBy')).toHaveAttribute('data-source', 'template');
      expect(screen.getByTestId('trust-inheritance-showManagedBy')).toHaveTextContent('Partner template');
      expect(screen.getByTestId('trust-inheritance-showPercentages')).toHaveTextContent('Breeze default');
      expect(screen.getByTestId('trust-inheritance-showDeviceCount')).toHaveTextContent('Set for this organization');
      expect(screen.getByTestId('trust-inheritance-hiddenControlIds')).toHaveAttribute('data-source', 'template');
    });

    it('Reset to inherited is offered only for the page’s own values and sends null', async () => {
      const onReload = mountWithSources({ showDeviceCount: 'page', showManagedBy: 'template' });
      expect(screen.queryByTestId('trust-reset-showManagedBy')).toBeNull();
      fireEvent.click(screen.getByTestId('trust-reset-showDeviceCount'));
      await waitFor(() => expect(api.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', { showDeviceCount: null, expectedRevision: 3 }));
      await waitFor(() => expect(onReload).toHaveBeenCalled());
    });

    it('resetting the hidden-controls list sends hiddenControlIds: null', async () => {
      mountWithSources({ hiddenControlIds: 'page' }, { hiddenControlIds: ['edr_coverage'] });
      fireEvent.click(screen.getByTestId('trust-reset-hiddenControlIds'));
      await waitFor(() => expect(api.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', { hiddenControlIds: null, expectedRevision: 3 }));
    });

    it('a toggle flipped locally reads as set for this organization while the save is in flight', async () => {
      let release: (r: Response) => void = () => {};
      api.updateTrustPage.mockReturnValueOnce(new Promise<Response>((r) => { release = r; }));
      mountWithSources({ showManagedBy: 'template' }, { showManagedBy: null });
      fireEvent.click(screen.getByTestId('trust-toggle-showManagedBy'));
      await waitFor(() => expect(screen.getByTestId('trust-inheritance-showManagedBy')).toHaveAttribute('data-source', 'page'));
      release(ok());
    });

    it('no reset without write access', () => {
      mountWithSources({ showDeviceCount: 'page' }, {}, false);
      expect(screen.getByTestId('trust-reset-showDeviceCount')).toBeDisabled();
    });
  });
});

describe('TrustControlsSection: a change made elsewhere is not written over', () => {
  const stale = () => new Response(JSON.stringify({ error: 'stale', code: 'REVISION_MISMATCH' }), { status: 409 });
  const answer = (over: Record<string, unknown>) => new Response(JSON.stringify({ data: { page: page(over) } }), { status: 200 });
  const el = (over: Record<string, unknown>, onReload: () => Promise<void> = async () => {}) => (
    <TrustControlsSection orgId="o1" orgFetch={orgFetch} state={state(over) as never} controls={controls as never} canWrite onReload={onReload} onReloadControls={onReloadControls} />
  );
  beforeEach(() => { vi.clearAllMocks(); });

  it('a list changed elsewhere refuses the switch: it goes back, says why and reads the page again', async () => {
    api.updateTrustPage.mockResolvedValue(stale());
    api.getTrustPage.mockResolvedValue(state({ hiddenControlIds: ['disk_encryption'], publicationRevision: 4 }));
    const onReload = vi.fn(async () => {});
    render(el({}, onReload));
    fireEvent.click(screen.getByTestId('trust-control-switch-edr_coverage'));
    await waitFor(() => expect(toast.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringContaining('set back') })));
    await waitFor(() => expect(screen.getByTestId('trust-control-switch-edr_coverage')).toHaveAttribute('aria-checked', 'true'));
    expect(api.updateTrustPage).toHaveBeenCalledTimes(1);
    expect(onReload).toHaveBeenCalled();
  });

  it('a change to something else does not refuse the switch: it is sent again with the new revision', async () => {
    api.updateTrustPage.mockResolvedValueOnce(stale()).mockResolvedValueOnce(answer({ hiddenControlIds: ['edr_coverage'], publicationRevision: 5 }));
    api.getTrustPage.mockResolvedValue(state({ securityContactEmail: 'new@example.com', publicationRevision: 4 }));
    render(el({}));
    fireEvent.click(screen.getByTestId('trust-control-switch-edr_coverage'));
    await waitFor(() => expect(api.updateTrustPage).toHaveBeenLastCalledWith(orgFetch, 'o1', { hiddenControlIds: ['edr_coverage'], expectedRevision: 4 }));
    expect(toast.showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('a switch stays as saved, and the next one goes on from it, when the reload brought nothing new', async () => {
    api.updateTrustPage.mockResolvedValueOnce(answer({ hiddenControlIds: ['edr_coverage'], publicationRevision: 4 }))
      .mockResolvedValueOnce(answer({ hiddenControlIds: ['edr_coverage', 'disk_encryption'], publicationRevision: 5 }));
    render(el({}));
    fireEvent.click(screen.getByTestId('trust-control-switch-edr_coverage'));
    await waitFor(() => expect(screen.getByTestId('trust-control-switch-disk_encryption')).toBeEnabled());
    expect(screen.getByTestId('trust-control-switch-edr_coverage')).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(screen.getByTestId('trust-control-switch-disk_encryption'));
    await waitFor(() => expect(api.updateTrustPage).toHaveBeenLastCalledWith(orgFetch, 'o1', { hiddenControlIds: ['edr_coverage', 'disk_encryption'], expectedRevision: 4 }));
  });

  it('says the page could not be read again, not that this setting was changed, when that is what happened', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    api.updateTrustPage.mockResolvedValue(stale());
    api.getTrustPage.mockRejectedValue(new Error('offline'));
    render(el({}));
    fireEvent.click(screen.getByTestId('trust-control-switch-edr_coverage'));
    await waitFor(() => expect(toast.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringContaining('could not be read again') })));
    await waitFor(() => expect(screen.getByTestId('trust-control-switch-edr_coverage')).toHaveAttribute('aria-checked', 'true'));
    err.mockRestore();
  });

  it('a switch saved on the second try stays as saved when the reload brought nothing new; the next one is checked again', async () => {
    api.updateTrustPage.mockResolvedValueOnce(stale()).mockResolvedValueOnce(answer({ hiddenControlIds: ['edr_coverage'], publicationRevision: 5 })).mockResolvedValue(stale());
    api.getTrustPage.mockResolvedValue(state({ publicationRevision: 4 }));
    render(el({}));
    const sw = screen.getByTestId('trust-control-switch-edr_coverage');
    fireEvent.click(sw);
    await waitFor(() => expect(api.updateTrustPage).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(sw).toBeEnabled());
    expect(sw).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(screen.getByTestId('trust-toggle-showPercentages'));
    await waitFor(() => expect(api.updateTrustPage).toHaveBeenNthCalledWith(3, orgFetch, 'o1', { showPercentages: true, expectedRevision: 3 }));
  });

  it('two quick clicks send one request', async () => {
    let release: (r: Response) => void = () => {};
    api.updateTrustPage.mockReturnValueOnce(new Promise<Response>((r) => { release = r; }));
    render(el({}));
    const sw = screen.getByTestId('trust-control-switch-edr_coverage');
    sw.click(); sw.click();
    expect(api.updateTrustPage).toHaveBeenCalledTimes(1);
    release(answer({ hiddenControlIds: ['edr_coverage'], publicationRevision: 4 }));
    await waitFor(() => expect(sw).toBeEnabled());
  });
});

it('offers Retry when the control results could not be read, and keeps the focus with them', async () => {
  const section = (shown: unknown, onReloadControls: () => Promise<void>) =>
    <TrustControlsSection orgId="o1" orgFetch={orgFetch} state={state() as never} controls={shown as never} canWrite={false} onReload={async () => {}} onReloadControls={onReloadControls} />;
  let done: () => void = () => {};
  const reread = vi.fn(() => new Promise<void>((resolve) => { done = resolve; }));
  const view = render(section(null, reread));
  const retry = screen.getByTestId('trust-controls-retry');
  retry.focus();
  fireEvent.click(retry);
  fireEvent.click(retry);
  expect(reread).toHaveBeenCalledTimes(1);
  view.rerender(section(controls, reread));
  await act(async () => { done(); });
  expect(screen.queryByTestId('trust-controls-unavailable')).toBeNull();
  await waitFor(() => expect(screen.getByTestId('trust-controls-group-endpoint_protection')).toContainElement(document.activeElement as HTMLElement));
});

it('says nothing about the control results when the session ended', () => {
  render(<TrustControlsSection orgId="o1" orgFetch={orgFetch} state={state() as never} controls={undefined} canWrite={false} onReload={async () => {}} onReloadControls={onReloadControls} />);
  expect(screen.getByTestId('trust-controls-section')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
});
