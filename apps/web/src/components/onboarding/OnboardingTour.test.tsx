import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import OnboardingTour from './OnboardingTour';

const DONE = 'breeze-onboarding-complete';
/** What is on the page: true = drawn, false = in the page but not drawn at this width. */
const page = (targets: Record<string, boolean>) => {
  const host = document.createElement('div');
  host.id = 'page';
  for (const [name, drawn] of Object.entries(targets)) {
    const el = document.createElement('div');
    el.dataset.tour = name;
    el.getClientRects = () => (drawn ? [new DOMRect(0, 0, 40, 40)] : []) as unknown as DOMRectList;
    host.append(el);
  }
  document.body.append(host);
};
const draw = (name: string) => {
  document.querySelector<HTMLElement>(`[data-tour="${name}"]`)!.getClientRects = () => [new DOMRect(0, 0, 40, 40)] as unknown as DOMRectList;
};
const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const title = () => screen.queryByRole('heading')?.textContent ?? null;
const next = () => fireEvent.click(screen.getByRole('button', { name: 'Next' }));

describe('OnboardingTour', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    document.getElementById('page')?.remove();
  });

  it('goes through all steps when all targets are drawn', () => {
    page({ 'sidebar-nav': true, search: true, 'org-switcher': true, 'ai-assistant': true });
    render(<OnboardingTour />);
    pass(1500);
    const titles = [title()];
    for (const n of [1, 2, 3]) {
      expect(screen.getByText(`${n} of 4`)).toBeInTheDocument();
      next();
      titles.push(title());
    }
    expect(new Set(titles).size).toBe(4);
    expect(screen.getByText('4 of 4')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(title()).toBeNull();
    expect(window.localStorage.getItem(DONE)).toBe('true');
  });

  it('skips a target that is not drawn, shows no card without one, and counts only what it shows', () => {
    page({ 'sidebar-nav': false, search: true, 'org-switcher': false, 'ai-assistant': true });
    render(<OnboardingTour />);
    pass(1500);
    expect(title()).toBeNull();
    pass(500);
    const first = title();
    expect(first).not.toBeNull();
    expect(screen.getByText('1 of 2')).toBeInTheDocument();
    expect(document.querySelector('[data-tour="sidebar-nav"]')).not.toHaveClass('tour-highlight');
    expect(document.querySelector('[data-tour="search"]')).toHaveClass('tour-highlight');
    next();
    expect(title()).not.toBe(first);
    expect(screen.getByText('2 of 2')).toBeInTheDocument();
    expect(document.querySelector('[data-tour="ai-assistant"]')).toHaveClass('tour-highlight');
    expect(screen.getByRole('button', { name: 'Got it' })).toBeInTheDocument();
  });

  it('waits for a target that is drawn a little later', () => {
    page({ 'sidebar-nav': false, search: true });
    render(<OnboardingTour />);
    pass(1500);
    draw('sidebar-nav');
    pass(500);
    expect(screen.getByText('1 of 2')).toBeInTheDocument();
    expect(document.querySelector('[data-tour="sidebar-nav"]')).toHaveClass('tour-highlight');
  });

  it('a press on the page before the first card does not end a tour that nobody has seen', () => {
    page({ 'sidebar-nav': false, search: true });
    render(<OnboardingTour />);
    pass(1500);
    fireEvent.mouseDown(document.body);
    pass(500);
    expect(title()).not.toBeNull();
    fireEvent.mouseDown(document.body);
    expect(title()).toBeNull();
    expect(window.localStorage.getItem(DONE)).toBe('true');
  });

  it('shows nothing when no target is drawn', () => {
    page({ 'sidebar-nav': false });
    render(<OnboardingTour />);
    for (let n = 0; n < 10; n += 1) pass(500);
    expect(title()).toBeNull();
    expect(document.querySelector('.fixed')).toBeNull();
  });
});
