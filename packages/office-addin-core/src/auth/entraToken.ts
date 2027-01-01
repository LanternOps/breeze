/**
 * Entra ID access-token acquisition (spec §3):
 *   1. Office SSO — OfficeRuntime.auth.getAccessToken({ allowSignInPrompt: false }).
 *      Works when the MSP centrally deployed the add-in and pre-authorized the
 *      Office client app (Task 2 prerequisite d). Silent, no UI ever.
 *   2. MSAL popup fallback — first-run consent / sideload / SSO error path.
 *      Popups must originate from a user gesture, so the silent boot path
 *      (App.tsx) uses getEntraTokenSilent and only the sign-in button uses
 *      getEntraTokenInteractive.
 *   3. Once the popup signed somebody in, the add-in stays with THAT account
 *      (also over a reload of the pane) until sign-out. Otherwise a person who
 *      chose another account would silently become the Office account again.
 * D4: swapping the fallback to NAA (createNestablePublicClientApplication)
 * later only touches this file.
 */
import { getEntraClientId } from '../config';

export type EntraTokenDeps = {
  getSsoToken: () => Promise<string>;
  getMsalToken: () => Promise<string>;
  /** "Use another account": the Microsoft window with the choice of accounts. */
  chooseAccountToken?: () => Promise<string>;
};

/** Set while the popup's account, not the Office account, is the one in use. */
const POPUP_ACCOUNT_KEY = 'breeze-office-addin-popup-account';
/** Only used when the storage refuses to keep it. */
let popupAccount = false;

function usesPopupAccount(): boolean {
  try {
    return popupAccount || sessionStorage.getItem(POPUP_ACCOUNT_KEY) === '1';
  } catch {
    return popupAccount;
  }
}

function setUsesPopupAccount(value: boolean): void {
  popupAccount = false;
  try {
    if (value) sessionStorage.setItem(POPUP_ACCOUNT_KEY, '1');
    else sessionStorage.removeItem(POPUP_ACCOUNT_KEY);
  } catch {
    popupAccount = value; // holds until the pane is reloaded
  }
}

/** Scope on the add-in's own app registration (matches the manifest's WebApplicationInfo Resource). */
export function msalScopes(): string[] {
  return [`api://${window.location.host}/${getEntraClientId()}/access_as_user`];
}

async function officeSsoToken(): Promise<string> {
  const officeRuntime = (
    globalThis as {
      OfficeRuntime?: { auth?: { getAccessToken?: (opts: object) => Promise<string> } };
    }
  ).OfficeRuntime;
  if (!officeRuntime?.auth?.getAccessToken) throw new Error('Office SSO unavailable');
  return officeRuntime.auth.getAccessToken({ allowSignInPrompt: false });
}

let msalInstancePromise: Promise<
  import('@azure/msal-browser').PublicClientApplication
> | null = null;

function getMsalInstance() {
  if (!msalInstancePromise) {
    msalInstancePromise = (async () => {
      const { PublicClientApplication } = await import('@azure/msal-browser');
      const pca = new PublicClientApplication({
        auth: {
          clientId: getEntraClientId(),
          authority: 'https://login.microsoftonline.com/organizations',
          redirectUri: `${window.location.origin}/taskpane.html`,
        },
        cache: { cacheLocation: 'sessionStorage' },
        // MSAL 5 otherwise waits for a message from a "redirect bridge" page,
        // which the add-ins do not have: the popup then never reports back and
        // closing it is not noticed either.
        system: { enableLegacyPolling: true },
      });
      await pca.initialize();
      return pca;
    })();
    msalInstancePromise.catch(() => {
      msalInstancePromise = null; // for example offline: the next click loads it again
    });
  }
  return msalInstancePromise;
}

/** Load MSAL before the click: a browser opens a popup only shortly after one. */
export function prepareEntraPopup(): void {
  getMsalInstance().catch(() => {}); // the click itself reports it
}

type Msal = Awaited<ReturnType<typeof getMsalInstance>>;

/** The account the person last chose; before any choice the first one known. */
function msalAccount(pca: Msal) {
  return pca.getActiveAccount() ?? pca.getAllAccounts()[0] ?? null;
}

async function popupToken(pca: Msal, prompt?: 'select_account'): Promise<string> {
  const popup = await pca.acquireTokenPopup({ scopes: msalScopes(), ...(prompt ? { prompt } : {}) });
  pca.setActiveAccount(popup.account);
  setUsesPopupAccount(true);
  return popup.accessToken;
}

async function msalPopupToken(): Promise<string> {
  try {
    return await msalSilentToken();
  } catch {
    return popupToken(await getMsalInstance());
  }
}

async function msalChooseAccountToken(): Promise<string> {
  return popupToken(await getMsalInstance(), 'select_account');
}

/** Cache and refresh token only: no window and no hidden frame, so it answers quickly. */
async function msalSilentToken(): Promise<string> {
  const { CacheLookupPolicy } = await import('@azure/msal-browser');
  const pca = await getMsalInstance();
  const account = msalAccount(pca);
  if (!account) throw Object.assign(new Error('No Microsoft account to renew'), { errorCode: 'no_account_error' });
  const silent = await pca.acquireTokenSilent({
    scopes: msalScopes(),
    account,
    cacheLookupPolicy: CacheLookupPolicy.AccessTokenAndRefreshToken,
  });
  return silent.accessToken;
}

/** Notes which account is in use. The function it returns puts that back and
 *  drops accounts that came since: for a form that was left without a result. */
export function holdEntraAccount(): () => Promise<void> {
  const used = usesPopupAccount();
  const before = getMsalInstance()
    .then((pca) => ({
      pca,
      active: pca.getActiveAccount(),
      known: new Set(pca.getAllAccounts().map((a) => a.homeAccountId)),
    }))
    .catch(() => null); // never loaded, so nobody was chosen either
  return async () => {
    setUsesPopupAccount(used);
    const state = await before;
    if (!state) return;
    try {
      state.pca.setActiveAccount(state.active);
      for (const account of state.pca.getAllAccounts()) {
        if (!state.known.has(account.homeAccountId)) await state.pca.clearCache({ account });
      }
    } catch (err) {
      console.warn('[breeze] could not put the Microsoft account back', entraErrorForLog(err));
    }
  };
}

/** Sign-out: drop the popup's accounts and tokens from this pane. Never rejects. */
export async function forgetEntraAccounts(): Promise<void> {
  const used = usesPopupAccount() || msalInstancePromise !== null;
  setUsesPopupAccount(false);
  if (!used) return;
  try {
    const pca = await getMsalInstance();
    pca.setActiveAccount(null);
    await pca.clearCache();
  } catch (err) {
    console.warn('[breeze] could not clear the Microsoft sign-in cache', entraErrorForLog(err));
  }
}

export const defaultEntraTokenDeps: EntraTokenDeps = {
  getSsoToken: officeSsoToken,
  getMsalToken: msalPopupToken,
  chooseAccountToken: msalChooseAccountToken,
};

/** Silent only — never opens UI. Throws when nobody can be signed in that way. */
export async function getEntraTokenSilent(
  deps: EntraTokenDeps = defaultEntraTokenDeps,
): Promise<string> {
  if (deps === defaultEntraTokenDeps && usesPopupAccount()) return msalSilentToken();
  return deps.getSsoToken();
}

/** Full chain: silent Office SSO, then MSAL popup. Call from a user gesture. */
export async function getEntraTokenInteractive(
  deps: EntraTokenDeps = defaultEntraTokenDeps,
): Promise<string> {
  if (deps === defaultEntraTokenDeps && usesPopupAccount()) return deps.getMsalToken();
  try {
    return await deps.getSsoToken();
  } catch {
    return deps.getMsalToken();
  }
}

/** "Use another account": always the Microsoft window with the choice. Call from a user gesture. */
export async function getEntraTokenChooseAccount(
  deps: EntraTokenDeps = defaultEntraTokenDeps,
): Promise<string> {
  return (deps.chooseAccountToken ?? msalChooseAccountToken)();
}

function entraErrorCode(err: unknown): string | null {
  const code = err && typeof err === 'object' ? (err as { errorCode?: unknown }).errorCode : undefined;
  return typeof code === 'string' ? code : null;
}

/** Microsoft could not be reached or is busy: says nothing about the account. */
const TEMPORARY_ENTRA_CODES = new Set<string | number>([
  'network_error',
  'no_network_connectivity',
  'post_request_failed',
  'get_request_failed',
  'endpoints_resolution_error',
  'openid_config_error',
  'failed_to_parse_response',
  'timed_out',
  13008, // Office: a former call is still under way
]);

/**
 * Why a silent token did not come. `person`: Microsoft wants to see somebody.
 * `unclear`: Office gives the same codes with and without a network, so the
 * caller has to find out whether there is one.
 */
export function silentEntraFailure(err: unknown): 'person' | 'temporary' | 'unclear' {
  const code = entraErrorForLog(err).code;
  if (code !== null && TEMPORARY_ENTRA_CODES.has(code)) return 'temporary';
  if (code === 'no_account_error') return 'person';
  return err instanceof Error && err.name === 'InteractionRequiredAuthError' ? 'person' : 'unclear';
}

/** The address of the account a Microsoft token is for, to show it. Not a proof of anything. */
export function entraTokenAddress(token: string): string | null {
  try {
    const part = token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(part), (c) => c.charCodeAt(0));
    const claims = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    for (const name of ['preferred_username', 'upn', 'unique_name', 'email']) {
      const value = claims[name];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  } catch {
    /* not a token we can read */
  }
  return null;
}

/** What the person can do about a failed Microsoft window; null when we cannot tell. */
export function entraFailureMessage(err: unknown): string | null {
  switch (entraErrorCode(err)) {
    case 'popup_window_error':
    case 'empty_window_error':
      return 'Your browser blocked the Microsoft sign-in popup. Allow popups for this add-in, then try again.';
    case 'user_cancelled':
      return 'Microsoft sign-in was cancelled. Try again.';
    default:
      return null;
  }
}

/** For the console. Only names and codes: a message can hold an address with a sign-in code in it. */
export function entraErrorForLog(err: unknown): { name: string; code: string | number | null } {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  return {
    name: err instanceof Error ? err.name : typeof err,
    code: entraErrorCode(err) ?? (typeof code === 'number' ? code : null),
  };
}
