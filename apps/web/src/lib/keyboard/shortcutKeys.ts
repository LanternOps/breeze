import { useEffect, useState } from 'react';

/** The modifier of this computer's shortcuts. In the browser only: the server does not know the computer. */
export function modifierKey(): 'Cmd' | 'Ctrl' {
  return /mac/i.test(navigator.platform) ? 'Cmd' : 'Ctrl';
}

/**
 * Names a shortcut with the keys of this computer: `keys('Shift+A')` is
 * "Cmd+Shift+A" on a Mac and "Ctrl+Shift+A" elsewhere. The first render says
 * Ctrl, as the server does.
 */
export function useShortcutKeys(): (rest: string) => string {
  const [modifier, setModifier] = useState<'Cmd' | 'Ctrl'>('Ctrl');
  useEffect(() => setModifier(modifierKey()), []);
  return (rest) => `${modifier}+${rest}`;
}
