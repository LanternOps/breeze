import { createContext, useContext } from 'react';

import type { PromptIdentity } from '../prompt/identity';

/**
 * The MSP identity for the main window (spec §3, "Which name goes where"):
 * read once by the shell (`usePromptIdentity`) and shared, so there is one
 * subscription and one logo object URL. Outside the shell it is empty.
 */
export interface ShellIdentity {
  identity: PromptIdentity | null;
  /** A local `blob:` URL for the synced logo bytes, or null. */
  logoUrl: string | null;
  /** The locale of the last branding sync (catalog chrome such as Notifications). */
  locale: string | null;
  /**
   * The agent synced that it has no identity for this device (re-enrolment,
   * another partner), as opposed to no connection. Absent means false.
   */
  cleared?: boolean;
}

const EMPTY: ShellIdentity = { identity: null, logoUrl: null, locale: null };

export const ShellIdentityContext = createContext<ShellIdentity>(EMPTY);

export function useShellIdentity(): ShellIdentity {
  return useContext(ShellIdentityContext);
}

/** The partner name for "who you are dealing with" slots, or null (use the "your IT team" copy). */
export function usePartnerName(): string | null {
  return useShellIdentity().identity?.partnerName ?? null;
}
