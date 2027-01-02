import type { KeyboardEvent } from 'react';

/** Enter as a command, not the one that confirms a text being composed (Safari reports that with key code 229 only). */
const isEnter = (event: KeyboardEvent) => event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229;

/**
 * Keeps Enter in one of the filter's inputs from submitting a form around the filter. Returns whether it was
 * pressed in the box of a condition's single number or text (`data-single-value`, set by `ValueInput`).
 */
export function enterInValue(event: KeyboardEvent): boolean {
  if (!isEnter(event) || !(event.target instanceof HTMLInputElement)) return false;
  event.preventDefault();
  return event.target.hasAttribute('data-single-value') || event.target.hasAttribute('data-enter-applies');
}
