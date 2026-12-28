import type { ReactNode } from 'react';
import { vi } from 'vitest';
import { UnsavedFormsContext, useUnsavedForms } from './unsavedForms';

/** A page with nothing but the guard, for the test of one card. */
export function PageWithGuard({ children }: { children: ReactNode }) {
  const { register } = useUnsavedForms();
  return <UnsavedFormsContext.Provider value={register}>{children}</UnsavedFormsContext.Provider>;
}

/** Starts to leave the page, and says whether it asked first. */
export function asksBeforeLeaving(): boolean {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  document.dispatchEvent(new Event('astro:before-preparation', { cancelable: true }));
  const asked = confirm.mock.calls.length > 0;
  confirm.mockRestore();
  return asked;
}
