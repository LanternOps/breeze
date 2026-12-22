import { describe, expect, it } from 'vitest';
import { parseSlaMinutes } from './slaMinutes';

describe('parseSlaMinutes', () => {
  it.each([
    ['90', 90], [' 0 ', 0], ['4h', 240], ['4 H', 240], ['1h 30m', 90], ['1h30', 90], ['1h30min', 90],
    ['45m', 45], ['45 min', 45], ['1.5h', 90], ['1,5h', 90], ['525600', 525_600],
  ])('%s is %i minutes', (text, minutes) => {
    expect(parseSlaMinutes(text)).toBe(minutes);
  });

  it('reads an empty field as no target', () => {
    expect(parseSlaMinutes('  ')).toBeNull();
  });

  it.each(['abc', '4x', '4h abc', '-5', '1.5', '60a', '1e3', 'h', 'm', '0.01h', '525601', '9000h', '1h 1.5m'])('refuses %s', (text) => {
    expect(parseSlaMinutes(text)).toBeUndefined();
  });
});
