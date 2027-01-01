import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import AiModelPicker from './AiModelPicker';
import { useAiModelPickerStore } from '@/stores/aiModelPickerStore';
import type { AiModelChoicesDto } from '@breeze/shared';

const base: AiModelChoicesDto = {
  surface: 'chat', allowUserChoice: true, defaultOfferingId: 'def', current: { offeringId: 'def', options: null },
  choices: [
    { offeringId: 'def', displayName: 'Sonnet 5.5', contextTokens: 1_000_000, funding: 'platform',
      priceHint: { inputCentsPerM: 300, outputCentsPerM: 1500, fast: null }, thinkingMode: 'adaptive',
      options: { effort: ['low', 'medium', 'high'], speed: ['standard'], budgetThinking: false }, defaults: { effort: 'medium' }, disabled: null },
    { offeringId: 'opus', displayName: 'Opus 5.5', contextTokens: 1_000_000, funding: 'platform',
      priceHint: { inputCentsPerM: 500, outputCentsPerM: 2500, fast: { inputCentsPerM: 1000, outputCentsPerM: 5000 } }, thinkingMode: 'adaptive',
      options: { effort: ['low', 'high', 'max'], speed: ['standard', 'fast'], budgetThinking: false }, defaults: {},
      disabled: { reason: 'permission_required', permission: 'ai_models:premium', roleNames: ['Senior Tech'] } },
    { offeringId: 'haiku', displayName: 'Haiku 4.5', contextTokens: 200_000, funding: 'platform',
      priceHint: { inputCentsPerM: 100, outputCentsPerM: 500, fast: null }, thinkingMode: 'budget',
      options: { effort: [], speed: ['standard'], budgetThinking: true }, defaults: {}, disabled: null },
  ],
};

function setChoices(c: AiModelChoicesDto | null) {
  useAiModelPickerStore.setState({ choices: c, selection: null, loading: false });
}

beforeEach(() => useAiModelPickerStore.getState().reset());

describe('AiModelPicker (spec §11)', () => {
  it('lists each offering with name, context size and price hint', () => {
    setChoices(base);
    render(<AiModelPicker />);
    fireEvent.click(screen.getByTestId('ai-model-picker-button'));
    const def = screen.getByTestId('ai-model-option-def');
    expect(def.textContent).toContain('Sonnet 5.5');
    expect(def.textContent).toContain('1M');
    expect(def.textContent).toContain('$3');
    expect(def.textContent).toContain('$15');
  });
  it('a permission-gated offering is disabled with "requires <role>"', () => {
    setChoices(base);
    render(<AiModelPicker />);
    fireEvent.click(screen.getByTestId('ai-model-picker-button'));
    const opus = screen.getByTestId('ai-model-option-opus');
    expect(opus).toHaveAttribute('aria-disabled', 'true');
    expect(opus.textContent).toContain('Senior Tech');
  });
  it('shows only the options the selected model supports: effort for adaptive, thinking for budget', () => {
    setChoices(base);
    render(<AiModelPicker />);
    expect(screen.getByTestId('ai-model-effort')).toBeInTheDocument();
    // One control style on the row: the native select is sized like the model button beside it.
    const box = (el: HTMLElement) => el.className.split(' ').filter((c) => /^(text-|px-|py-|rounded|border)/.test(c)).sort();
    expect(box(screen.getByTestId('ai-model-effort'))).toEqual(box(screen.getByTestId('ai-model-picker-button')));
    expect(screen.queryByTestId('ai-model-thinking')).toBeNull();
    fireEvent.click(screen.getByTestId('ai-model-picker-button'));
    fireEvent.click(screen.getByTestId('ai-model-option-haiku'));
    expect(screen.queryByTestId('ai-model-effort')).toBeNull();
    expect(screen.getByTestId('ai-model-thinking')).toBeInTheDocument();
  });
  it('Fast shows its higher rate, and only where Fast is selectable', () => {
    setChoices({ ...base, choices: base.choices.map((c) => (c.offeringId === 'opus' ? { ...c, disabled: null } : c)) });
    render(<AiModelPicker />);
    expect(screen.queryByTestId('ai-model-fast')).toBeNull();
    fireEvent.click(screen.getByTestId('ai-model-picker-button'));
    fireEvent.click(screen.getByTestId('ai-model-option-opus'));
    expect(screen.getByTestId('ai-model-fast').textContent).toContain('$10');
  });
  it('everything is hidden when the surface is locked', () => {
    setChoices({ ...base, allowUserChoice: false, choices: [] });
    const { container } = render(<AiModelPicker />);
    expect(container).toBeEmptyDOMElement();
  });
  it('is disabled while a reply streams (switch only between turns)', () => {
    setChoices(base);
    render(<AiModelPicker disabled />);
    expect(screen.getByTestId('ai-model-picker-button')).toBeDisabled();
  });

  it('variant="inline": one muted line inside the composer, no bordered row; effort is named for assistive tech', () => {
    setChoices(base);
    render(<AiModelPicker variant="inline" />);
    const row = screen.getByTestId('ai-model-picker');
    expect(row.className).not.toMatch(/(^|\s)border-t(\s|$)/);
    expect(row.className).toContain('text-muted-foreground');
    expect(row.className).not.toContain('flex-wrap');
    expect(screen.getByTestId('ai-model-picker-button').textContent).toContain('Sonnet 5.5');
    const effort = screen.getByTestId('ai-model-effort');
    expect(effort).toHaveAttribute('aria-label', 'Effort');
    expect(row.textContent).not.toContain('Effort');
    // The store behaviour is unchanged: picking still selects.
    fireEvent.click(screen.getByTestId('ai-model-picker-button'));
    fireEvent.click(screen.getByTestId('ai-model-option-haiku'));
    expect(useAiModelPickerStore.getState().effective().offeringId).toBe('haiku');
  });

  describe('without the mouse', () => {
    it('names the model in use and chooses another; the focus stays on the button', async () => {
      const user = userEvent.setup();
      setChoices(base);
      render(<AiModelPicker />);
      const button = screen.getByRole('button', { name: 'Model: Sonnet 5.5' });
      button.focus();
      await user.keyboard('{Enter}');
      expect(screen.getByTestId('ai-model-option-def')).toHaveFocus();
      expect(screen.getByTestId('ai-model-option-def')).toHaveAttribute('aria-checked', 'true');
      await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
      expect(useAiModelPickerStore.getState().effective().offeringId).toBe('haiku');
      expect(screen.queryByTestId('ai-model-option-haiku')).toBeNull();
      expect(screen.getByRole('button', { name: 'Model: Haiku 4.5' })).toHaveFocus();
    });

    it('a model that needs a role can be read, not chosen', async () => {
      const user = userEvent.setup();
      setChoices(base);
      render(<AiModelPicker />);
      screen.getByTestId('ai-model-picker-button').focus();
      await user.keyboard('{Enter}{ArrowDown}');
      expect(screen.getByTestId('ai-model-option-opus')).toHaveFocus();
      await user.keyboard('{Enter}');
      expect(useAiModelPickerStore.getState().effective().offeringId).toBe('def');
    });

    it('Escape closes the list and nothing else', async () => {
      const user = userEvent.setup();
      const onPage = vi.fn();
      document.addEventListener('keydown', onPage);
      setChoices(base);
      render(<AiModelPicker />);
      screen.getByTestId('ai-model-picker-button').focus();
      await user.keyboard('{Enter}');
      onPage.mockClear();
      await user.keyboard('{Escape}');
      document.removeEventListener('keydown', onPage);
      expect(screen.queryByTestId('ai-model-option-def')).toBeNull();
      expect(screen.getByTestId('ai-model-picker-button')).toHaveFocus();
      expect(onPage).not.toHaveBeenCalled();
    });
  });
});
