import { describe, expect, it } from 'vitest';
import { DEVICE_FUNCTION_KEYS } from '@breeze/shared';
import { CHIP_TONE } from '../components/shared/chipTones';
import {
  DEVICE_FUNCTION_KEYS as WEB_KEYS,
  getDeviceFunctionLabel,
  getDeviceFunctionSourceColor,
  isCustomFunctionKey,
} from './deviceFunctions';

describe('lib/deviceFunctions', () => {
  it('re-exports the shared SSOT unchanged', () => {
    expect(WEB_KEYS).toBe(DEVICE_FUNCTION_KEYS);
  });

  it('labels known keys from the shared table, custom keys from their label, and falls back to the slug', () => {
    expect(getDeviceFunctionLabel('file_server')).toBe('File server');
    expect(getDeviceFunctionLabel('file_server', 'ignored')).toBe('File server');
    expect(getDeviceFunctionLabel('custom:pos', 'POS terminal')).toBe('POS terminal');
    expect(getDeviceFunctionLabel('custom:pos', '   ')).toBe('pos');
    expect(getDeviceFunctionLabel('custom:pos')).toBe('pos');
    expect(getDeviceFunctionLabel(null)).toBe('');
    expect(getDeviceFunctionLabel('weird')).toBe('weird');
  });

  it('identifies custom keys', () => {
    expect(isCustomFunctionKey('custom:pos')).toBe(true);
    expect(isCustomFunctionKey('kiosk')).toBe(false);
    expect(isCustomFunctionKey(null)).toBe(false);
  });

  it('colours ai and manual distinctly and falls back for anything else', () => {
    expect(getDeviceFunctionSourceColor('ai')).not.toBe(getDeviceFunctionSourceColor('manual'));
    expect(getDeviceFunctionSourceColor('bogus')).toBe(getDeviceFunctionSourceColor(null));
  });

  it('takes the colours of a source from the shared chip tones', () => {
    for (const source of ['ai', 'manual', null]) expect(Object.values(CHIP_TONE)).toContain(getDeviceFunctionSourceColor(source));
  });
});
