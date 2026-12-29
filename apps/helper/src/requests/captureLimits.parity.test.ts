import { describe, expect, it } from 'vitest';
import rust from '../../src-tauri/src/screen_capture/mod.rs?raw';
import { MAX_INPUT_BYTES, MAX_PIXELS, MAX_SIDE } from './imagePrep';

// The Rust reader refuses a captured file by the same limits as a pasted
// image, so the two stay in step. This reads the Rust source.

function rustConst(name: string): number {
  const m = rust.match(new RegExp(`pub\\(crate\\) const ${name}: \\w+ = ([^;]+);`));
  if (!m) throw new Error(`${name} not found in screen_capture/mod.rs`);
  const expr = m[1].replace(/_/g, '');
  if (!/^[\d\s*]+$/.test(expr)) throw new Error(`${name} is not a plain product: ${m[1]}`);
  return expr.split('*').reduce((acc: number, n: string) => acc * Number(n.trim()), 1);
}

describe('capture limits (#13495)', () => {
  it('the Rust reader and imagePrep agree on side, pixels and bytes', () => {
    expect(rustConst('MAX_SIDE')).toBe(MAX_SIDE);
    expect(rustConst('MAX_PIXELS')).toBe(MAX_PIXELS);
    expect(rustConst('CAPTURE_MAX_BYTES')).toBe(MAX_INPUT_BYTES);
  });

  it('the reader is not vacuous', () => {
    expect(() => rustConst('NO_SUCH_LIMIT')).toThrow();
  });
});
