import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import OnboardingTour from './OnboardingTour';

const TARGETS = ['sidebar-nav', 'search', 'org-switcher', 'ai-assistant'];

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  // The account button of a phone: 318 to 350 px in a window of 360.
  document.body.innerHTML = TARGETS.map((name) => `<div data-tour="${name}"></div>`).join('');
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ top: 12, bottom: 48, height: 36, left: 318, right: 350, width: 32, x: 318, y: 12 } as DOMRect);
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); document.body.innerHTML = ''; });

it('no step puts its card nearer than 8 px to a side of the window', () => {
  render(<OnboardingTour />);
  act(() => { vi.advanceTimersByTime(1500); });
  const wanted = ['358px', '334px - 9rem', '334px - 9rem', '334px - 9rem'];
  wanted.forEach((left, step) => {
    const card = screen.getByTestId('onboarding-tour-card');
    // The right limit, 100vw less the card and 8px, is written by jsdom in an order of its own.
    expect(card.style.left).toContain(`clamp(8px, ${left}, `);
    expect(card.style.left).toMatch(/\(8px \+ 18rem\).*100vw/);
    // Nothing moves it sideways after that, and a window narrower than the card cuts nothing off.
    expect(card.style.transform).not.toContain('translateX');
    expect(card).toHaveClass('w-72', 'max-w-[calc(100vw-16px)]');
    if (step < 3) fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  });
  fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
  expect(screen.queryByTestId('onboarding-tour-card')).toBeNull();
});
