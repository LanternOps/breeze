// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@/lib/i18n';
const api = vi.hoisted(() => ({ getTrustFaq: vi.fn(), putTrustFaq: vi.fn() }));
vi.mock('@/lib/api/trustPageContent', () => api);
vi.mock('@/components/common/RichTextEditor', () => ({
  default: ({ value, onChange, testId }: { value: string; onChange: (h: string) => void; testId: string }) => (
    <textarea data-testid={testId} value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));
import TrustFaqSection from './TrustFaqSection';

const orgFetch = vi.fn() as never;
const mount = (canWrite = true) => {
  const onReload = vi.fn(async () => {});
  render(<TrustFaqSection orgId="o1" orgFetch={orgFetch} state={{ page: { publicationRevision: 4 } } as never} canWrite={canWrite} onReload={onReload} />);
  return onReload;
};

describe('TrustFaqSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getTrustFaq.mockResolvedValue({ items: [{ question: 'Where is data stored?', answerHtml: '<p>US</p>' }], publicationRevision: 4 });
    api.putTrustFaq.mockResolvedValue(new Response(JSON.stringify({ data: {} }), { status: 200 }));
  });

  it('loads existing items, adds one, and Save sends expectedRevision with the whole list', async () => {
    const onReload = mount();
    expect(await screen.findByTestId('trust-faq-question-0')).toHaveValue('Where is data stored?');
    fireEvent.click(screen.getByTestId('trust-faq-add'));
    fireEvent.change(screen.getByTestId('trust-faq-question-1'), { target: { value: 'Is data encrypted?' } });
    fireEvent.change(screen.getByTestId('trust-faq-answer-1'), { target: { value: '<p>Yes</p>' } });
    fireEvent.click(screen.getByTestId('trust-faq-save'));
    await waitFor(() => expect(api.putTrustFaq).toHaveBeenCalledWith(orgFetch, 'o1', 4, [
      { question: 'Where is data stored?', answerHtml: '<p>US</p>' },
      { question: 'Is data encrypted?', answerHtml: '<p>Yes</p>' },
    ]));
    await waitFor(() => expect(onReload).toHaveBeenCalled());
  });

  it('reorders and removes items', async () => {
    mount();
    await screen.findByTestId('trust-faq-question-0');
    fireEvent.click(screen.getByTestId('trust-faq-add'));
    fireEvent.change(screen.getByTestId('trust-faq-question-1'), { target: { value: 'Second question' } });
    fireEvent.click(screen.getByTestId('trust-faq-up-1'));
    expect(screen.getByTestId('trust-faq-question-0')).toHaveValue('Second question');
    fireEvent.click(screen.getByTestId('trust-faq-remove-0'));
    expect(screen.getByTestId('trust-faq-question-0')).toHaveValue('Where is data stored?');
  });

  it('blocks Save on a question shorter than 5 characters or an answer over the raw cap', async () => {
    mount();
    await screen.findByTestId('trust-faq-question-0');
    fireEvent.change(screen.getByTestId('trust-faq-question-0'), { target: { value: 'abcd' } });
    expect(screen.getByTestId('trust-faq-save')).toBeDisabled();
    fireEvent.change(screen.getByTestId('trust-faq-question-0'), { target: { value: 'abcde' } });
    expect(screen.getByTestId('trust-faq-save')).not.toBeDisabled();
    fireEvent.change(screen.getByTestId('trust-faq-answer-0'), { target: { value: 'x'.repeat(2001) } });
    expect(screen.getByTestId('trust-faq-save')).toBeDisabled();
  });

  it('is read-only without write permission', async () => {
    mount(false);
    expect(await screen.findByTestId('trust-faq-question-0')).toBeDisabled();
    expect(screen.getByTestId('trust-faq-save')).toBeDisabled();
  });

  it('a failed load never lets Add or Save run (a replace-all Save would wipe the saved FAQ)', async () => {
    api.getTrustFaq.mockRejectedValue(new Error('boom'));
    mount();
    await screen.findByTestId('trust-faq-load-error');
    expect(screen.getByTestId('trust-faq-add')).toBeDisabled();
    expect(screen.getByTestId('trust-faq-save')).toBeDisabled();
  });

  it('Save sends the revision the list was loaded at', async () => {
    const onReload = vi.fn(async () => {});
    const view = (rev: number) => <TrustFaqSection orgId="o1" orgFetch={orgFetch} state={{ page: { publicationRevision: rev } } as never} canWrite onReload={onReload} />;
    const utils = render(view(4));
    await screen.findByTestId('trust-faq-question-0');
    fireEvent.change(screen.getByTestId('trust-faq-question-0'), { target: { value: 'Edited question' } });
    utils.rerender(view(6));
    fireEvent.click(screen.getByTestId('trust-faq-save'));
    await waitFor(() => expect(api.putTrustFaq).toHaveBeenCalledWith(orgFetch, 'o1', 4, expect.any(Array)));
  });

  it('a failed load shows a retry that reloads', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    api.getTrustFaq.mockRejectedValueOnce(new Error('boom'));
    mount();
    await screen.findByTestId('trust-faq-load-error');
    expect(api.getTrustFaq).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('trust-faq-retry'));
    expect(await screen.findByTestId('trust-faq-question-0')).toHaveValue('Where is data stored?');
    expect(api.getTrustFaq).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('trust-faq-load-error')).toBeNull();
    expect(screen.queryByTestId('trust-faq-retry')).toBeNull();
    fireEvent.change(screen.getByTestId('trust-faq-question-0'), { target: { value: 'Edited after the retry' } });
    expect(screen.getByTestId('trust-faq-save')).not.toBeDisabled();
    err.mockRestore();
  });

  it('a failed reload offers retry, and the retry never replaces unsaved rows', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = (rev: number) => <TrustFaqSection orgId="o1" orgFetch={orgFetch} state={{ page: { publicationRevision: rev } } as never} canWrite onReload={vi.fn(async () => {})} />;
    const { rerender } = render(view(4));
    await screen.findByTestId('trust-faq-question-0');
    api.getTrustFaq.mockRejectedValueOnce(new Error('boom'));
    rerender(view(5));
    expect(await screen.findByTestId('trust-faq-retry')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('trust-faq-question-0'), { target: { value: 'Edited locally' } });
    expect(screen.getByTestId('trust-faq-load-error')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('trust-faq-retry'));
    await waitFor(() => expect(screen.queryByTestId('trust-faq-load-error')).toBeNull());
    expect(screen.getByTestId('trust-faq-question-0')).toHaveValue('Edited locally');
    err.mockRestore();
  });

  it('a retry that fails again keeps the alert and the retry', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    api.getTrustFaq.mockRejectedValueOnce(new Error('boom')).mockRejectedValueOnce(new Error('boom again'));
    mount();
    fireEvent.click(await screen.findByTestId('trust-faq-retry'));
    await waitFor(() => expect(api.getTrustFaq).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId('trust-faq-load-error')).toBeInTheDocument();
    expect(screen.getByTestId('trust-faq-retry')).toBeInTheDocument();
    expect(screen.getByTestId('trust-faq-save')).toBeDisabled();
    err.mockRestore();
  });

  it('an older load resolving after a newer one applies nothing (rows and Save revision stay the newer ones)', async () => {
    const settle: Array<(v: unknown) => void> = [];
    api.getTrustFaq.mockImplementation(() => new Promise((r) => { settle.push(r); }));
    const view = (rev: number) => <TrustFaqSection orgId="o1" orgFetch={orgFetch} state={{ page: { publicationRevision: rev } } as never} canWrite onReload={vi.fn(async () => {})} />;
    const { rerender } = render(view(4));
    rerender(view(5));
    await waitFor(() => expect(settle).toHaveLength(2));
    settle[1]!({ items: [{ question: 'Newer question', answerHtml: '<p>n</p>' }], publicationRevision: 5 });
    expect(await screen.findByTestId('trust-faq-question-0')).toHaveValue('Newer question');
    settle[0]!({ items: [{ question: 'Older question', answerHtml: '<p>o</p>' }], publicationRevision: 4 });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByTestId('trust-faq-question-0')).toHaveValue('Newer question');
    fireEvent.change(screen.getByTestId('trust-faq-question-0'), { target: { value: 'Edited here' } });
    fireEvent.click(screen.getByTestId('trust-faq-save'));
    await waitFor(() => expect(api.putTrustFaq).toHaveBeenCalledWith(orgFetch, 'o1', 5, expect.any(Array)));
  });
});

describe('TrustFaqSection: a change made elsewhere is not written over', () => {
  const stale = () => new Response(JSON.stringify({ error: 'stale', code: 'REVISION_MISMATCH' }), { status: 409 });
  const view = (rev: number) => <TrustFaqSection orgId="o1" orgFetch={orgFetch} state={{ page: { publicationRevision: rev } } as never} canWrite onReload={vi.fn(async () => {})} />;
  const answer = (q: string, rev: number) => ({ items: [{ question: q, answerHtml: '<p>US</p>' }], publicationRevision: rev });
  const type = (value: string) => fireEvent.change(screen.getByTestId('trust-faq-question-0'), { target: { value } });
  beforeEach(() => { vi.clearAllMocks(); });

  it("another section's own save leaves the typed text and moves the revision on, so Save is not refused", async () => {
    api.getTrustFaq.mockResolvedValueOnce(answer('Where is data stored?', 4)).mockResolvedValue(answer('Where is data stored?', 5));
    api.putTrustFaq.mockResolvedValue(new Response(JSON.stringify({ data: answer('Typed here', 6) }), { status: 200 }));
    const { rerender } = render(view(4));
    await screen.findByTestId('trust-faq-question-0');
    type('Typed here');
    rerender(view(5));
    await waitFor(() => expect(api.getTrustFaq).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('trust-faq-question-0')).toHaveValue('Typed here'));
    await new Promise((r) => setTimeout(r, 0));
    fireEvent.click(screen.getByTestId('trust-faq-save'));
    await waitFor(() => expect(api.putTrustFaq).toHaveBeenCalledWith(orgFetch, 'o1', 5, answer('Typed here', 0).items));
  });

  it('a list changed elsewhere is shown next to the own one; nothing is sent until the choice, then the own list is saved', async () => {
    api.getTrustFaq.mockResolvedValueOnce(answer('Where is data stored?', 4)).mockResolvedValue(answer('Theirs now', 5));
    api.putTrustFaq.mockResolvedValueOnce(stale()).mockResolvedValue(new Response(JSON.stringify({ data: answer('Typed here', 6) }), { status: 200 }));
    render(view(4));
    await screen.findByTestId('trust-faq-question-0');
    type('Typed here');
    fireEvent.click(screen.getByTestId('trust-faq-save'));
    const box = await screen.findByTestId('trust-faq-conflict');
    expect(screen.getByTestId('trust-faq-conflict-saved')).toHaveTextContent('Theirs now');
    expect(screen.getByTestId('trust-faq-conflict-own')).toHaveTextContent('Typed here');
    expect(box).toHaveFocus();
    await waitFor(() => expect(screen.getByTestId('trust-faq-conflict-keep')).toBeEnabled());
    expect(screen.getByTestId('trust-faq-save')).toBeDisabled();
    expect(api.putTrustFaq).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('trust-faq-conflict-keep'));
    fireEvent.click(screen.getByTestId('trust-faq-save'));
    await waitFor(() => expect(api.putTrustFaq).toHaveBeenLastCalledWith(orgFetch, 'o1', 5, answer('Typed here', 0).items));
  });

  it('an untouched list has nothing to save: it cannot be sent over a list changed elsewhere', async () => {
    api.getTrustFaq.mockResolvedValue(answer('Saved before', 4));
    render(view(4));
    await screen.findByTestId('trust-faq-question-0');
    expect(screen.getByTestId('trust-faq-save')).toBeDisabled();
    type('Typed here');
    expect(screen.getByTestId('trust-faq-save')).toBeEnabled();
  });

  it('"use the saved value" puts the other list into the form', async () => {
    api.getTrustFaq.mockResolvedValueOnce(answer('Where is data stored?', 4)).mockResolvedValue(answer('Theirs now', 5));
    const { rerender } = render(view(4));
    await screen.findByTestId('trust-faq-question-0');
    type('Typed here');
    rerender(view(5));
    fireEvent.click(await screen.findByTestId('trust-faq-conflict-use'));
    expect(screen.getByTestId('trust-faq-question-0')).toHaveValue('Theirs now');
    expect(screen.queryByTestId('trust-faq-conflict')).toBeNull();
  });
});
