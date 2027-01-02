import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { jsonRes, GW } from './testFixtures';

const fetchWithAuth = vi.fn();
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
const showToast = vi.fn();
vi.mock('../../shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import { UnsavedFormsContext } from '../unsavedForms';
import ManualModelForm from './ManualModelForm';

beforeEach(() => { fetchWithAuth.mockReset(); showToast.mockReset(); });

const fill = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });

/** What happened, in order; the read of the list never ends. */
const inOrder = () => {
  const steps: string[] = [];
  showToast.mockImplementation((toast: { type: string }) => { steps.push(toast.type); });
  return {
    steps,
    onClose: vi.fn(() => { steps.push('closed'); }),
    onSaved: vi.fn(() => { steps.push('read'); return new Promise<void>(() => {}); }),
  };
};

describe('ManualModelForm', () => {
  it('disables Save for an empty or invalid model id', () => {
    render(<ManualModelForm connectionId={GW} onSaved={vi.fn()} onClose={vi.fn()} />);
    const save = screen.getByTestId('ai-manual-model-save') as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fill('ai-manual-model-id', 'has space');
    expect(save.disabled).toBe(true);
    fill('ai-manual-model-id', 'qwen2.5-coder:7b');
    expect(save.disabled).toBe(false);
  });

  it('POSTs modelId (and displayName when given) and closes', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ id: 'o1' }, 201));
    const onSaved = vi.fn();
    const onClose = vi.fn();
    render(<ManualModelForm connectionId={GW} onSaved={onSaved} onClose={onClose} />);
    fill('ai-manual-model-id', 'qwen2.5-coder:7b');
    fill('ai-manual-model-name', 'Qwen Coder');
    fireEvent.click(screen.getByTestId('ai-manual-model-save'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(`/ai/models/connections/${GW}/offerings`, expect.objectContaining({ method: 'POST' })));
    expect(JSON.parse(String(fetchWithAuth.mock.calls[0]![1].body))).toEqual({ modelId: 'qwen2.5-coder:7b', displayName: 'Qwen Coder' });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onSaved).toHaveBeenCalled();
  });

  it('sends prices only when all four are filled, typed in dollars per 1M tokens', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ id: 'o1' }, 201));
    render(<ManualModelForm connectionId={GW} onSaved={vi.fn()} onClose={vi.fn()} />);
    fill('ai-manual-model-id', 'm1');
    fill('ai-manual-model-price-input', '0.10');
    expect((screen.getByTestId('ai-manual-model-save') as HTMLButtonElement).disabled).toBe(true);
    fill('ai-manual-model-price-output', '0.2');
    fill('ai-manual-model-price-cache-read', '0.01');
    fill('ai-manual-model-price-cache-write', '0.12');
    fireEvent.click(screen.getByTestId('ai-manual-model-save'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    expect(JSON.parse(String(fetchWithAuth.mock.calls[0]![1].body))).toEqual({
      modelId: 'm1', prices: { inputCentsPerM: 10, outputCentsPerM: 20, cacheReadCentsPerM: 1, cacheWriteCentsPerM: 12 },
    });
  });

  it('takes a decimal comma, and says how to type 10,000 instead of taking it for 10', () => {
    render(<ManualModelForm connectionId={GW} onSaved={vi.fn()} onClose={vi.fn()} />);
    fill('ai-manual-model-id', 'm1');
    for (const field of ['input', 'output', 'cache-read', 'cache-write']) fill(`ai-manual-model-price-${field}`, '2,50');
    expect(screen.getByTestId('ai-manual-model-save')).toBeEnabled();
    fill('ai-manual-model-price-input', '10,000');
    expect(screen.getByRole('alert')).toHaveTextContent('type 10000 for ten thousand');
    expect(screen.getByTestId('ai-manual-model-save')).toBeDisabled();
  });

  it('tells the page that something is typed, so that leaving the section asks too', () => {
    const register = vi.fn();
    render(<UnsavedFormsContext.Provider value={register}><ManualModelForm connectionId={GW} onSaved={vi.fn()} onClose={vi.fn()} /></UnsavedFormsContext.Provider>);
    expect(register).toHaveBeenLastCalledWith(expect.any(String), false);
    fill('ai-manual-model-id', 'm1');
    expect(register).toHaveBeenLastCalledWith(expect.any(String), true);
  });

  it('asks before a typed model is dropped', () => {
    const onClose = vi.fn();
    render(<ManualModelForm connectionId={GW} onSaved={vi.fn()} onClose={onClose} />);
    fill('ai-manual-model-price-input', '3');
    fireEvent.click(screen.getByTestId('ai-manual-model-cancel'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a 409 duplicate_model shows the mapped message and keeps the form open', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ error: 'x', code: 'duplicate_model' }, 409));
    const onClose = vi.fn();
    render(<ManualModelForm connectionId={GW} onSaved={vi.fn()} onClose={onClose} />);
    fill('ai-manual-model-id', 'm1');
    fireEvent.click(screen.getByTestId('ai-manual-model-save'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(/already/i) })));
    expect(onClose).not.toHaveBeenCalled();
  });

  // The Drawer primitive adds no body padding or scroll: the caller owns both,
  // and the footer must sit outside the scroll area so Save is never clipped.
  it('pads and scrolls its body, with the actions in a footer outside it', () => {
    render(<ManualModelForm connectionId={GW} onSaved={vi.fn()} onClose={vi.fn()} />);
    const body = screen.getByTestId('ai-manual-model-drawer-body');
    expect(body.className).toMatch(/\boverflow-y-auto\b/);
    expect(body.className).toMatch(/\bpx-5\b/);
    const footer = screen.getByTestId('ai-manual-model-drawer-footer');
    expect(body.contains(footer)).toBe(false);
    expect(footer.contains(screen.getByTestId('ai-manual-model-save'))).toBe(true);
  });
});

describe('after the model was added', () => {
  it('closes, says so, and only then has the list read', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ id: 'o1' }, 201));
    const { steps, onClose, onSaved } = inOrder();
    render(<ManualModelForm connectionId={GW} onSaved={onSaved} onClose={onClose} />);
    fill('ai-manual-model-id', 'm1');
    fireEvent.click(screen.getByTestId('ai-manual-model-save'));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(steps).toEqual(['closed', 'success', 'read']);
  });
});
