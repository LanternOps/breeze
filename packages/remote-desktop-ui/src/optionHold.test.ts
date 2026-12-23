import { describe, expect, it } from 'vitest';
import { OptionHold } from './optionHold';

const ALT = { type: 'key_down', key: 'alt' };
function held() {
  const option = new OptionHold();
  option.hold(ALT);
  return option;
}

describe('OptionHold (#15055)', () => {
  it('sends nothing for an Option that typed text', () => {
    const option = held();
    option.usedForText();
    expect(option.release()).toBeNull();
  });

  it('gives the key_down back once, for a shortcut or for Option on its own', () => {
    const option = held();
    expect(option.take()).toBe(ALT);
    expect(option.release()).toBeNull();
    expect(held().release()).toBe(ALT);
  });

  it('a shortcut after text under the same Option still needs Alt', () => {
    const option = held();
    option.usedForText();
    expect(option.take()).toBe(ALT);
  });

  it('starts each press afresh', () => {
    const option = held();
    option.usedForText();
    option.release();
    // Text typed without Option says nothing about the next press.
    option.usedForText();
    option.hold(ALT);
    expect(option.release()).toBe(ALT);
  });

  it('Shift pressed under Option is a chord; Shift from the letter before is not', () => {
    const chord = held();
    chord.shiftDown();
    expect(chord.shiftUp()).toBe(ALT);
    const letterBefore = held();
    expect(letterBefore.shiftUp()).toBeNull();
    expect(letterBefore.release()).toBeNull();
  });

  it('forgets a held-back press on focus loss', () => {
    const option = held();
    option.clear();
    expect(option.release()).toBeNull();
  });
});
