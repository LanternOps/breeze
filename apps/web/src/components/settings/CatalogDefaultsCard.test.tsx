import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nextProvider } from 'react-i18next';
import { i18n } from '../../lib/i18n';
import CatalogDefaultsCard from './CatalogDefaultsCard';

const fetchMock = vi.fn();
vi.mock('../../stores/auth', () => ({ useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }), fetchWithAuth: (...args: unknown[]) => fetchMock(...args) }));

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValueOnce({
    ok: true,
    json: async () => ({
      currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30,
      defaultMarkupPercent: '12.50', autoTaxHardware: true, catalogAiStyle: 'Concise',
    }),
  });
});

function renderCard() {
  return render(<I18nextProvider i18n={i18n}><CatalogDefaultsCard /></I18nextProvider>);
}

it('loads and renders the three catalog defaults', async () => {
  renderCard();
  expect(await screen.findByTestId('catalog-defaults-markup')).toHaveValue(12.5);
  expect(screen.getByTestId('catalog-defaults-auto-tax-hardware')).toBeChecked();
});

it('puts the label of the markup above its field, like the help text below it', async () => {
  renderCard();
  const field = await screen.findByTestId('catalog-defaults-markup');
  // The field is narrower than the card from `sm` on, so an inline label would stand against it.
  expect(field.previousElementSibling).toHaveAttribute('for', field.id);
  expect(field.previousElementSibling).toHaveClass('block');
});

it('PATCHes the three required base fields alongside the three catalog fields', async () => {
  fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({}) }); // the PATCH response
  // save() reloads on success, so a third GET follows the PATCH.
  fetchMock.mockResolvedValueOnce({
    ok: true,
    json: async () => ({
      currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30,
      defaultMarkupPercent: '12.50', autoTaxHardware: true, catalogAiStyle: 'Concise',
    }),
  });
  renderCard();
  await screen.findByTestId('catalog-defaults-markup');
  await userEvent.click(screen.getByTestId('catalog-defaults-save'));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
  const [, patchInit] = fetchMock.mock.calls[1];
  const body = JSON.parse((patchInit as RequestInit).body as string);
  expect(body).toMatchObject({
    currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30,
    defaultMarkupPercent: 12.5, autoTaxHardware: true, catalogAiStyle: 'Concise',
  });
});

it('is not shown to a person who may not read the defaults', async () => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: false, status: 403, json: async () => ({}) });
  const { container } = renderCard();
  await waitFor(() => expect(container).toBeEmptyDOMElement());
});

it('a read that failed for another reason still says so and offers Retry', async () => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
  renderCard();
  expect(await screen.findByTestId('catalog-defaults-load-error')).toHaveTextContent('Retry');
});

describe('saving keeps the form and the place in it', () => {
  const defaults = (over: Record<string, unknown> = {}) => ({
    ok: true, status: 200,
    json: async () => ({
      currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30,
      defaultMarkupPercent: '12.50', autoTaxHardware: true, catalogAiStyle: 'Concise', ...over,
    }),
  });
  const held = () => {
    let release!: (value: unknown) => void;
    return { answer: new Promise((resolve) => { release = resolve; }), release };
  };
  const pressSave = async (user: ReturnType<typeof userEvent.setup>) => {
    act(() => screen.getByTestId('catalog-defaults-save').focus());
    await user.keyboard('{Enter}');
  };

  it('the focus stays on Save while it is sent and read again, and a second press sends nothing', async () => {
    const patch = held();
    const read = held();
    fetchMock.mockReturnValueOnce(patch.answer).mockReturnValueOnce(read.answer);
    const user = userEvent.setup();
    renderCard();
    const save = await screen.findByTestId('catalog-defaults-save');
    await pressSave(user);
    expect(save).toBeEnabled();
    expect(save).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => patch.release({ ok: true, status: 200, json: async () => ({}) }));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(document.activeElement).toBe(save);
    await act(async () => read.release(defaults({ defaultMarkupPercent: '15.00' })));
    expect(screen.getByTestId('catalog-defaults-markup')).toHaveValue(15);
    expect(save).toBeInTheDocument();
    expect(document.activeElement).toBe(save);
  });

  it('what is typed while it is read again stays', async () => {
    const read = held();
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) }).mockReturnValueOnce(read.answer);
    const user = userEvent.setup();
    renderCard();
    await screen.findByTestId('catalog-defaults-save');
    await pressSave(user);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await user.type(screen.getByTestId('catalog-defaults-ai-style'), ' and warm');
    await act(async () => read.release(defaults()));
    expect(screen.getByTestId('catalog-defaults-ai-style')).toHaveValue('Concise and warm');
  });

  it('saved, but not read again: the form stays with what was sent', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
    const user = userEvent.setup();
    renderCard();
    const markup = await screen.findByTestId('catalog-defaults-markup');
    await user.clear(markup);
    await user.type(markup, '20');
    await pressSave(user);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await act(async () => {});
    expect(screen.queryByTestId('catalog-defaults-load-error')).toBeNull();
    expect(screen.getByTestId('catalog-defaults-markup')).toHaveValue(20);
  });

  it('Retry after a failed first read keeps the focus in the card', async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) }).mockResolvedValue(defaults());
    const user = userEvent.setup();
    renderCard();
    const retry = await screen.findByRole('button', { name: 'Retry' });
    act(() => retry.focus());
    await user.keyboard('{Enter}');
    await screen.findByTestId('catalog-defaults-card');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { level: 2 })));
  });
});
