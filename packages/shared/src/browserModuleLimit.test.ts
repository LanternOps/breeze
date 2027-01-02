import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error plain .mjs consumed by astro configs, no typings
import { browserModuleLimit, MAX_BROWSER_MODULE_BYTES } from '../browserModuleLimit.mjs';

const generate = (renderedLength: number) => {
  const error = vi.fn();
  const chunk = { fileName: 'src.js', modules: { '/x/domains.json': { renderedLength } } };
  browserModuleLimit().generateBundle.call({ error }, {}, { 'src.js': chunk, 'a.css': { fileName: 'a.css' } });
  return error;
};

describe('browser module limit', () => {
  it('fails the build and names an oversized module', () => {
    expect(generate(MAX_BROWSER_MODULE_BYTES + 1)).toHaveBeenCalledWith(expect.stringContaining('/x/domains.json'));
    expect(generate(MAX_BROWSER_MODULE_BYTES)).not.toHaveBeenCalled();
  });

  it('checks the browser build only', () => {
    const { applyToEnvironment } = browserModuleLimit();
    expect(['client', 'ssr', 'prerender'].filter((name) => applyToEnvironment({ name }))).toEqual(['client']);
  });

  it.each(['web', 'portal'])('%s registers it', (app) => {
    const config = readFileSync(fileURLToPath(new URL(`../../../apps/${app}/astro.config.mjs`, import.meta.url)), 'utf8');
    expect(config).toMatch(/plugins: \[[^\]]*\bbrowserModuleLimit\(\)[^\]]*\]/);
  });
});
