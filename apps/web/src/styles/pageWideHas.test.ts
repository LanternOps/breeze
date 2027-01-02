import { describe, expect, it } from 'vitest';

const sources = import.meta.glob(['../**/*.{ts,tsx,astro}', '!../**/*.test.*'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

// A style that asks the whole page what it holds makes the browser style the whole page again at every change
// inside it. One such class on the container of the messages doubled the time a page with charts needed.
describe('no class asks the whole page with :has()', () => {
  it('reads the sources', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(1000);
  });

  it('names the file that does', () => {
    const found = Object.entries(sources).filter(([, text]) => /\b(?:body|html|main):has\(/.test(text)).map(([path]) => path);
    expect(found, 'say what is open with a state or an attribute instead').toEqual([]);
  });
});
