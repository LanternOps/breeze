// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import '../../lib/i18n';
import CommandPalette from './CommandPalette';
import Header from './Header';

/** Every page renders the header on the server, where there is no browser to read from. */
describe('the header on the server', () => {
  it.each([['the palette', CommandPalette], ['the header with the palette in it', Header]])('renders %s', (_name, Part) => {
    expect(typeof window).toBe('undefined');
    expect(() => renderToString(<Part />)).not.toThrow();
  });
});
