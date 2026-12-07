import { describe, expect, it } from 'vitest';

import { availableTabs, firstTabFor, TABS, type AssistCapabilities } from './tabs';

const caps = (over: Partial<AssistCapabilities> = {}): AssistCapabilities => ({
  assistant: 'on',
  requests: 'on',
  files: true,
  firstTab: 'home',
  ...over,
});

describe('tab registry', () => {
  it('tabs render in order home, assistant, requests, computer, files and hide unavailable ones', () => {
    expect(TABS.map((t) => t.id)).toEqual(['home', 'assistant', 'requests', 'computer', 'files']);
    expect(availableTabs(caps()).map((t) => t.id)).toEqual(['home', 'assistant', 'requests', 'computer', 'files']);
    expect(availableTabs(caps({ requests: 'off', files: false })).map((t) => t.id)).toEqual([
      'home',
      'assistant',
      'computer',
    ]);
    expect(availableTabs(caps({ assistant: 'off' })).map((t) => t.id)).not.toContain('assistant');
  });

  it('a paused assistant keeps its tab', () => {
    expect(availableTabs(caps({ assistant: 'paused' })).map((t) => t.id)).toContain('assistant');
  });

  it('home and this computer are always available', () => {
    const none = caps({ assistant: 'off', requests: 'off', files: false });
    expect(availableTabs(none).map((t) => t.id)).toEqual(['home', 'computer']);
  });

  it('the first tab is caps.firstTab, or home when that tab is unavailable', () => {
    expect(firstTabFor(caps({ firstTab: 'assistant' }))).toBe('assistant');
    expect(firstTabFor(caps({ firstTab: 'computer' }))).toBe('computer');
    expect(firstTabFor(caps({ firstTab: 'requests', requests: 'off' }))).toBe('home');
    expect(firstTabFor(caps({ firstTab: 'assistant', assistant: 'off' }))).toBe('home');
  });

  it('every tab has a label key and a component', () => {
    for (const tab of TABS) {
      expect(tab.labelKey).toMatch(/^shell\.tab\./);
      expect(typeof tab.Component).toBe('function');
    }
  });
});
