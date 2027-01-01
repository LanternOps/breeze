import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error plain .mjs consumed by astro configs, no typings
import { SIDE_EFFECT_MODULES, sharedTreeShaking } from '../sharedTreeShaking.mjs';

const slashed = (path: string) => path.replaceAll('\\', '/');
const src = slashed(fileURLToPath(new URL('.', import.meta.url)));
const [shim] = SIDE_EFFECT_MODULES;
const generate = (modules: Record<string, { code: string | null }>) => {
  const error = vi.fn();
  sharedTreeShaking().generateBundle.call({ error }, {}, { 'a.js': { modules }, 'a.css': {} });
  return error;
};

describe('shared tree shaking', () => {
  it('fails the build when the zod jitless setting is dropped', () => {
    expect(generate({ [shim]: { code: 'config({ jitless: true });' } })).not.toHaveBeenCalled();
    expect(generate({ [shim]: { code: null } })).toHaveBeenCalledWith(expect.stringContaining('zodJitlessShim.ts'));
    expect(generate({})).toHaveBeenCalled();
  });

  it('keeps every module that is imported only for its side effect', () => {
    const targets = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((file) => /(?<!\.test)\.ts$/.test(file))
      .flatMap((file) => [...readFileSync(resolve(src, file), 'utf8').matchAll(/^import '(\.[^']+)'/gm)]
        .map(([, target]) => slashed(`${resolve(src, dirname(file), target!)}.ts`)));
    expect(targets.length).toBeGreaterThan(0);
    expect(targets.filter((target) => !SIDE_EFFECT_MODULES.includes(target))).toEqual([]);
  });

  it('leaves the server build and other packages alone', () => {
    const { applyToEnvironment, transform } = sharedTreeShaking();
    expect(['client', 'ssr', 'prerender'].filter((name) => applyToEnvironment({ name }))).toEqual(['client']);
    expect(transform('', `${src}index.ts`)).toEqual({ moduleSideEffects: false });
    expect([shim, '/x/node_modules/zod/index.js'].map((id) => transform('', id))).toEqual([undefined, undefined]);
  });

  it.each(['web', 'portal'])('%s registers it', (app) => {
    const config = readFileSync(resolve(src, `../../../apps/${app}/astro.config.mjs`), 'utf8');
    expect(config).toMatch(/plugins: \[[^\]]*\bsharedTreeShaking\(\)[^\]]*\]/);
  });
});
