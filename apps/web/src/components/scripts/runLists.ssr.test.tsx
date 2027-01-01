// @vitest-environment node
import '@/lib/i18n';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import DeviceScriptHistory from '../devices/DeviceScriptHistory';
import ScriptExecutionsPage from './ScriptExecutionsPage';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

// The server draws these first: no window, document or storage is there.
describe('the lists of script runs on the server', () => {
  it('draws the page of a script', () => {
    expect(typeof window).toBe('undefined');
    expect(renderToString(<ScriptExecutionsPage scriptId="s1" />)).toContain('data-testid="script-runs"');
  });

  it('draws the Scripts tab of a device', () => {
    expect(renderToString(<DeviceScriptHistory deviceId="d1" deviceName="Front Desk" />)).toContain('Latest per script');
  });
});
