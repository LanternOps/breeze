import { apiLogout, apiPrepareCfTerminalLogout, mintBearerForSignOut } from '../stores/auth';
import { useFeaturesStore } from '../stores/featuresStore';

export type SignOutResult = { kind: 'complete' } | { kind: 'navigating' } | { kind: 'partial'; message: string };

/**
 * "Sign out" for a screen that has no header menu (the waiting masks, the MFA
 * enrollment page): the same server sign-out the header menu uses (CF Access
 * terminal logout when it is on, apiLogout otherwise), bounded by their own
 * timeouts. A screen without an access token gets one refresh for a bearer
 * first. Local state is cleared either way; `partial` means the server sign-out
 * could not be confirmed.
 *
 * `readConfigFirst` is for pages outside the dashboard shell, where nothing has
 * read /config yet and the CF Access setting would still be its default.
 */
export async function signOutOfServer(opts: { readConfigFirst?: boolean } = {}): Promise<SignOutResult> {
  if (opts.readConfigFirst) await useFeaturesStore.getState().load();
  const bearer = await mintBearerForSignOut();
  if (useFeaturesStore.getState().cfAccessLogin?.enabled) {
    const outcome = await apiPrepareCfTerminalLogout(bearer);
    if (outcome.kind === 'ready') {
      window.location.assign(outcome.navigationUrl);
      return { kind: 'navigating' };
    }
    return { kind: 'partial', message: outcome.message };
  }
  const outcome = await apiLogout(bearer);
  return outcome.kind === 'complete' ? { kind: 'complete' } : { kind: 'partial', message: outcome.message };
}
