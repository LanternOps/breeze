// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@/lib/i18n';
const api = vi.hoisted(() => ({ updateTrustPage: vi.fn(), getTrustPage: vi.fn() }));
const toast = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('@/components/shared/Toast', () => toast);
vi.mock('@/lib/api/trustPage', () => api);
import TrustFrameworksSection from './TrustFrameworksSection';

const orgFetch = vi.fn() as never;
const options = (cisAvailable: boolean, suggested: string | null = null) =>
  ['cis_v8', 'essential_eight', 'cyber_essentials', 'nist_csf_2'].map((framework) => ({
    framework, available: framework !== 'cis_v8' || cisAvailable, suggested: framework === suggested,
  }));
const mount = (over: { cis?: boolean; suggested?: string | null; pageView?: string[] | null; source?: string; canWrite?: boolean } = {}) => {
  const pageView = over.pageView === undefined ? ['nist_csf_2'] : over.pageView;
  const state = {
    page: { publicationRevision: 7, frameworkView: pageView },
    effective: { values: { frameworkView: pageView ?? ['nist_csf_2'] }, sources: { frameworkView: over.source ?? (pageView ? 'page' : 'default') } },
    frameworkOptions: options(over.cis ?? false, over.suggested ?? null),
  };
  const onReload = vi.fn(async () => {});
  render(<TrustFrameworksSection orgId="o1" orgFetch={orgFetch} state={state as never} canWrite={over.canWrite ?? true} onReload={onReload} />);
  return onReload;
};

describe('TrustFrameworksSection', () => {
  beforeEach(() => { vi.clearAllMocks(); api.updateTrustPage.mockResolvedValue(new Response(JSON.stringify({ data: {} }), { status: 200 })); });

  it('disables the CIS checkbox with a licensing hint when it is unavailable', () => {
    mount({ cis: false });
    expect(screen.getByTestId('trust-frameworks-option-cis_v8')).toBeDisabled();
    expect(screen.getByTestId('trust-frameworks-cis-hint')).toHaveTextContent('Available once CIS licensing is confirmed');
    expect(screen.getByTestId('trust-frameworks-option-essential_eight')).not.toBeDisabled();
  });

  it('enables CIS and hides the hint when the deployment allows it', () => {
    mount({ cis: true });
    expect(screen.getByTestId('trust-frameworks-option-cis_v8')).not.toBeDisabled();
    expect(screen.queryByTestId('trust-frameworks-cis-hint')).toBeNull();
  });

  it('shows a suggestion chip for the suggested framework only', () => {
    mount({ suggested: 'essential_eight' });
    expect(screen.getByTestId('trust-frameworks-suggested-essential_eight')).toBeInTheDocument();
    expect(screen.queryByTestId('trust-frameworks-suggested-cyber_essentials')).toBeNull();
  });

  it('Save sends the selection with the loaded revision', async () => {
    const onReload = mount();
    fireEvent.click(screen.getByTestId('trust-frameworks-option-essential_eight'));
    fireEvent.click(screen.getByTestId('trust-frameworks-save'));
    await waitFor(() => expect(api.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', {
      frameworkView: ['essential_eight', 'nist_csf_2'], expectedRevision: 7,
    }));
    await waitFor(() => expect(onReload).toHaveBeenCalled());
  });

  it('Use default sends null (inherit)', async () => {
    mount({ pageView: ['essential_eight'] });
    fireEvent.click(screen.getByTestId('trust-frameworks-use-default'));
    await waitFor(() => expect(api.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', { frameworkView: null, expectedRevision: 7 }));
  });

  it('Use default is disabled while the page already inherits, and shows the source', () => {
    mount({ pageView: null, source: 'template' });
    expect(screen.getByTestId('trust-frameworks-use-default')).toBeDisabled();
    expect(screen.getByTestId('trust-frameworks-source')).toHaveTextContent(/partner template/i);
  });

  it('resyncs the checkboxes when the effective selection changes after a reload', () => {
    const base = { frameworkOptions: options(false) };
    const el = (view: string[], src: string) => (
      <TrustFrameworksSection orgId="o1" orgFetch={orgFetch} canWrite onReload={vi.fn(async () => {})}
        state={{ ...base, page: { publicationRevision: src === 'page' ? 7 : 8, frameworkView: src === 'page' ? view : null }, effective: { values: { frameworkView: view }, sources: { frameworkView: src } } } as never} />
    );
    const { rerender } = render(el(['essential_eight'], 'page'));
    expect(screen.getByTestId('trust-frameworks-option-essential_eight')).toBeChecked();
    rerender(el(['nist_csf_2'], 'default'));
    expect(screen.getByTestId('trust-frameworks-option-nist_csf_2')).toBeChecked();
    expect(screen.getByTestId('trust-frameworks-option-essential_eight')).not.toBeChecked();
  });

  describe('a view changed elsewhere is not written over', () => {
    const stale = () => new Response(JSON.stringify({ error: 'x', code: 'REVISION_MISMATCH' }), { status: 409 });
    const stateOf = (view: string[] | null, rev: number, inherited = ['nist_csf_2']) => ({
      page: { publicationRevision: rev, frameworkView: view },
      effective: { values: { frameworkView: view ?? inherited }, sources: { frameworkView: view ? 'page' : 'template' } },
      frameworkOptions: options(false),
    });
    const onReload = vi.fn(async () => {});
    const el = (s: unknown) => <TrustFrameworksSection orgId="o1" orgFetch={orgFetch} state={s as never} canWrite onReload={onReload} />;
    const box = (fw: string) => screen.getByTestId(`trust-frameworks-option-${fw}`);
    const save = () => fireEvent.click(screen.getByTestId('trust-frameworks-save'));

    it('keeps the unsaved ticks when the saved view changes, and asks', async () => {
      const { rerender } = render(el(stateOf(['nist_csf_2'], 7)));
      fireEvent.click(box('essential_eight'));
      rerender(el(stateOf(['cyber_essentials'], 8)));
      expect(box('essential_eight')).toBeChecked();
      expect(screen.getByTestId('trust-frameworks-conflict-saved')).toHaveTextContent('Cyber Essentials');
      expect(screen.getByTestId('trust-frameworks-conflict-own')).toHaveTextContent('Essential Eight');
      expect(screen.getByTestId('trust-frameworks-save')).toBeDisabled();
      fireEvent.click(screen.getByTestId('trust-frameworks-conflict-keep'));
      save();
      await waitFor(() => expect(api.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', { frameworkView: ['essential_eight', 'nist_csf_2'], expectedRevision: 8 }));
    });

    it('a 409 for a change to something else sends the ticks again', async () => {
      api.updateTrustPage.mockResolvedValueOnce(stale());
      api.getTrustPage.mockResolvedValue(stateOf(['nist_csf_2'], 9));
      render(el(stateOf(['nist_csf_2'], 7)));
      fireEvent.click(box('essential_eight'));
      save();
      await waitFor(() => expect(api.updateTrustPage).toHaveBeenLastCalledWith(orgFetch, 'o1', { frameworkView: ['essential_eight', 'nist_csf_2'], expectedRevision: 9 }));
      expect(toast.showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });

    it('an untouched view has nothing to save', () => {
      render(el(stateOf(['nist_csf_2'], 7)));
      expect(screen.getByTestId('trust-frameworks-save')).toBeDisabled();
    });

    it('"Use default" on an old page reads it again and says that the page was changed', async () => {
      api.updateTrustPage.mockResolvedValueOnce(stale());
      render(el(stateOf(['essential_eight'], 7)));
      fireEvent.click(screen.getByTestId('trust-frameworks-use-default'));
      await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
      expect(toast.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(/^The page was changed elsewhere/) }));
    });

    it('"Use default" drops unsaved ticks once it is saved, and the inherited view follows its source', async () => {
      const { rerender } = render(el(stateOf(['essential_eight'], 7)));
      fireEvent.click(box('cyber_essentials'));
      fireEvent.click(screen.getByTestId('trust-frameworks-use-default'));
      await waitFor(() => expect(onReload).toHaveBeenCalled());
      rerender(el(stateOf(null, 8)));
      expect(box('nist_csf_2')).toBeChecked();
      expect(box('cyber_essentials')).not.toBeChecked();
      expect(screen.queryByTestId('trust-frameworks-conflict')).toBeNull();
      expect(screen.getByTestId('trust-frameworks-taken-over')).toBeEmptyDOMElement();
      rerender(el(stateOf(null, 8, ['essential_eight'])));
      expect(box('essential_eight')).toBeChecked();
    });
  });

  it('is read-only without write access', () => {
    mount({ canWrite: false });
    expect(screen.getByTestId('trust-frameworks-option-nist_csf_2')).toBeDisabled();
    expect(screen.getByTestId('trust-frameworks-save')).toBeDisabled();
  });
});
