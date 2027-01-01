import { createContext, useContext } from 'react';

/**
 * True inside a form card whose save route refuses this person. Every field of
 * a tab reads it, one by one: a disabled fieldset around the tab would also turn
 * off what only explains a setting (the organization counts, help, Retry).
 */
export const FormLockContext = createContext(false);

export const useFormLocked = (): boolean => useContext(FormLockContext);
