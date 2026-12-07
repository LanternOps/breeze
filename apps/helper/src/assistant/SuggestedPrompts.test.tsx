// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { SUGGESTED_PROMPT_KEYS, SuggestedPrompts } from './SuggestedPrompts';

describe('SuggestedPrompts', () => {
  it('has the four plan keys, in order', () => {
    expect(SUGGESTED_PROMPT_KEYS).toEqual(['chat.suggest.slow', 'chat.suggest.printer', 'chat.suggest.password', 'chat.suggest.wifi']);
  });

  it('sends the translated text of the prompt pressed', () => {
    const onPick = vi.fn();
    render(<SuggestedPrompts onPick={onPick} />);
    expect(screen.getByRole('group', { name: 'Try one of these' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'The Wi-Fi keeps dropping' }));
    expect(onPick).toHaveBeenCalledWith('The Wi-Fi keeps dropping');
  });
});
