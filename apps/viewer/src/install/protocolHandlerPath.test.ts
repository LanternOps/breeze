import { describe, expect, it } from 'vitest';

// #12217: the stock Tauri WiX template registers breeze:// with `[!Path]`,
// which MSI expands to the 8.3 short path (C:\PROGRA~1\BREEZE~2\BREEZE~1.EXE),
// so a link-launched viewer runs as BREEZE~1.EXE. The override uses `[#Path]`.
const files = import.meta.glob(
  ['../../src-tauri/tauri.conf.json', '../../src-tauri/wix/main.wxs'],
  { query: '?raw', import: 'default', eager: true },
) as Record<string, string>;

const read = (suffix: string): string => {
  const hit = Object.entries(files).find(([k]) => k.endsWith(suffix));
  expect(hit, `${suffix} missing`).toBeDefined();
  return hit![1];
};

describe('viewer MSI breeze:// handler', () => {
  it('tauri.conf points the WiX bundler at the template override', () => {
    expect(JSON.parse(read('tauri.conf.json')).bundle.windows?.wix?.template).toBe('wix/main.wxs');
  });

  it('registers the protocol command and icon with the long path', () => {
    const block = read('main.wxs').match(/deep_link_protocols[\s\S]*?\{\{\/each/)?.[0] ?? '';
    expect(block).toContain('<RegistryValue Type="string" Value="&quot;[#Path]&quot; &quot;%1&quot;" />');
    expect(block).toContain('<RegistryValue Type="string" Value="&quot;[#Path]&quot;,0" />');
    expect(block).not.toContain('[!Path]');
  });

  it('header names the tauri-cli version the lockfile resolves', () => {
    expect(read('main.wxs').split('\n')[0]).toContain('Tauri CLI 2.12.6 msi/main.wxs');
  });
});
