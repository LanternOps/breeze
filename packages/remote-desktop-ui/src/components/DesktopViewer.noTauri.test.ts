import { describe, expect, it } from 'vitest';
import source from './DesktopViewer.tsx?raw';

// The component runs in the native viewer and, later, in a browser tab. Every
// native call goes through the RemoteDesktopHost it is given.
describe('DesktopViewer is host-agnostic (#12355)', () => {
  it('imports nothing from the Tauri runtime', () => {
    expect(source).not.toMatch(/@tauri-apps\//);
  });

  it('calls no Tauri command', () => {
    expect(source).not.toMatch(/\binvoke\s*[(<]/);
  });

  it('builds no Tauri-backed service of its own', () => {
    expect(source).not.toMatch(/createTauriClipboardIO|createNativeSessionEnd|getTauriPrefsStore|createTauriHost/);
  });
});
