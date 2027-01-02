/**
 * Breeze client-AI session: POST /client-ai/auth/exchange (Plan 1, authoritative
 * — see Pinned server contracts §1). Stores { sessionToken, user, org?, branding? }
 * in memory + sessionStorage; reExchange() is the single-flight silent renewal
 * the API client and App call when a session ran out or was refused.
 */
import { getApiBaseUrl } from '../config';
import {
  defaultEntraTokenDeps,
  forgetEntraAccounts,
  getEntraTokenChooseAccount,
  getEntraTokenInteractive,
  getEntraTokenSilent,
  silentEntraFailure,
  type EntraTokenDeps,
} from './entraToken';

export type ExchangeUser = { id: string; email: string; name: string | null };
/** Not sent by Plan 1 yet (Deviation D2) — typed optional so a later server addition needs zero client changes. */
export type ExchangeOrg = { id: string; name?: string | null };
export type ExchangeBranding = { displayName?: string | null; logoUrl?: string | null };

export type ExchangeResponse =
  | {
      persona?: 'client';
      accessToken: string;
      expiresInSeconds: number;
      user: ExchangeUser;
      org?: ExchangeOrg;
      branding?: ExchangeBranding;
    }
  | {
      persona: 'tech';
      accessToken: string;
      expiresInSeconds: number;
      user: ExchangeUser;
      partner: { id: string };
    };

export type AuthBlockKind =
  | 'not_provisioned'
  | 'disabled'
  | 'user_not_permitted'
  | 'account_inactive'
  | 'retryable'
  | 'unsupported_persona'
  /** office-addin only: 403 binding_denied/{epoch_advanced,revoked_relink} — the technician's
   *  Entra↔Breeze binding needs to be re-established via BindFlow. */
  | 'relink_required'
  /** office-addin only: 403 binding_denied/{user_inactive,membership_revoked} — hard stop,
   *  no self-serve recovery. */
  | 'access_revoked';

export class AuthBlockedError extends Error {
  constructor(
    public kind: AuthBlockKind,
    public errorCode: string,
    /** Set when the answer was no refusal (429, 5xx): the same question can succeed later. */
    public temporary: { retryAfterMs: number; windowMs?: number } | null = null,
  ) {
    super(`client-ai auth blocked: ${errorCode}`);
    this.name = 'AuthBlockedError';
  }
}

/** The exchange 401'd (stale/garbled Entra token). signIn retries once; then this propagates. */
export class InvalidEntraTokenError extends Error {
  constructor() {
    super('Entra token rejected by the exchange');
    this.name = 'InvalidEntraTokenError';
  }
}

/** The exchange returned 200 but the body doesn't match the ExchangeResponse
 *  contract (a proxy error page, a half-deployed server, a wrong endpoint).
 *  Never stored — storing it would crash consumers like ChatPane later. */
export class MalformedExchangeResponseError extends Error {
  constructor() {
    super('Exchange returned 200 with a body that does not match the ExchangeResponse contract');
    this.name = 'MalformedExchangeResponseError';
  }
}

/** The exchange could not be reached. */
class NoConnectionError extends Error {
  constructor() {
    super('The exchange could not be reached');
    this.name = 'NoConnectionError';
  }
}

/** The silent try got no answer that refuses. The next one comes by itself. */
export class ReconnectingError extends Error {
  constructor(
    public retryAfterMs = 0,
    /** The server limits how often it is asked: the pauses grow from this length. */
    public windowMs = 0,
  ) {
    super('The connection is being restored');
    this.name = 'ReconnectingError';
  }
}

/** Versioned discriminated union — the durable on-disk (sessionStorage) shape. */
export type ClientPersonaSession = {
  v: 2;
  persona: 'client';
  sessionToken: string;
  expiresAt: number; // epoch ms
  user: ExchangeUser;
  org: ExchangeOrg | null;
  branding: ExchangeBranding | null;
};

export type TechPersonaSession = {
  v: 2;
  persona: 'tech';
  sessionToken: string;
  expiresAt: number; // epoch ms
  user: ExchangeUser;
  partner: { id: string };
};

export type PersonaSession = ClientPersonaSession | TechPersonaSession;

/** Back-compat alias: the client-persona shape, as consumed by ChatPane/Word/Excel/PowerPoint. */
export type ClientSession = ClientPersonaSession;

const STORAGE_KEY = 'breeze-office-addin-session-v2';
/** Pre-Task-20 unversioned key. Never read — only ever removed, so a stale value can't bypass persona resolution. */
const LEGACY_STORAGE_KEY = 'breeze-client-ai-session';

/** Set at sign-out: the pane must not sign the person in again by itself. */
const SIGNED_OUT_KEY = 'breeze-office-addin-signed-out';

/** The last session, kept when it has run out: it still says WHO was signed in
 *  and as what. Its token is used only through getStoredSession. */
let current: PersonaSession | null = null;

export class SignedOutError extends Error {
  constructor() {
    super('Signed out');
    this.name = 'SignedOutError';
  }
}

/** Why there is no session and nobody should try silently: one refusal is
 *  enough, and after a sign-out there is none. null = a try is allowed. */
let noSilentTry: { reason: unknown } | null = null;

/** Set while tries fail for lack of a connection, until one gets an answer. */
let restoring: {
  tries: number;
  failedAt: number;
  /** The server asked for this pause (Retry-After): nobody asks before. */
  notBefore: number;
  timer: ReturnType<typeof setTimeout>;
} | null = null;

function stopRestoring(): void {
  if (restoring) clearTimeout(restoring.timer);
  restoring = null;
}

/** Sign-ins are numbered: an answer older than the newest sign-in or the
 *  sign-out is dropped, however late it arrives. */
let lastTicket = 0;
let oldestValidTicket = 0;

export type SessionEvent =
  | { type: 'signed_in'; session: PersonaSession }
  /** No connection: it goes on by itself, and one of the other two follows. */
  | { type: 'reconnecting' }
  /** `kind` is null when only a new sign-in is needed, and the block otherwise. */
  | { type: 'sign_in_needed'; kind: AuthBlockKind | null };

const listeners = new Set<(event: SessionEvent) => void>();

/** Returns the function that stops listening. */
export function onSessionEvent(listener: (event: SessionEvent) => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function emit(event: SessionEvent): void {
  for (const listener of [...listeners]) listener(event);
}

/** One string per person, role and tenant — to tell whether the same one is back. */
export function sessionOwner(session: PersonaSession | null = lastSession()): string | null {
  if (!session) return null;
  const tenant = session.persona === 'tech' ? session.partner.id : (session.org?.id ?? '');
  return [session.persona, tenant, session.user.id].join(':');
}

function isExchangeUser(value: unknown): value is ExchangeUser {
  if (!value || typeof value !== 'object') return false;
  const u = value as Record<string, unknown>;
  return (
    typeof u.id === 'string' &&
    typeof u.email === 'string' &&
    (u.name === null || typeof u.name === 'string')
  );
}

function isPartnerRef(value: unknown): value is { id: string } {
  if (!value || typeof value !== 'object') return false;
  return typeof (value as Record<string, unknown>).id === 'string';
}

function isPersonaSession(value: unknown): value is PersonaSession {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (v.v !== 2) return false;
  if (typeof v.sessionToken !== 'string' || typeof v.expiresAt !== 'number') return false;
  // `user` is dereferenced downstream (ChatPane reads session.user.email), so a
  // blob without it must not pass — same for the tech persona's partner id.
  if (!isExchangeUser(v.user)) return false;
  if (v.persona === 'client') return true;
  if (v.persona === 'tech') return isPartnerRef(v.partner);
  return false;
}

/** Parse+validate the persisted session WITHOUT the expiry check — reExchange
 *  needs the persona of an expired session to pick the right exchange endpoint. */
function readPersistedSession(): PersonaSession | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isPersonaSession(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function getStoredSession(): PersonaSession | null {
  // Sweep the legacy unversioned key on every access — it must never be read,
  // only removed, so it can never bypass persona resolution.
  try {
    sessionStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    /* storage may be unavailable */
  }
  const session = lastSession();
  return session && Date.now() < session.expiresAt ? session : null;
}

/** The last session, whether or not it has run out. */
function lastSession(): PersonaSession | null {
  current ??= readPersistedSession();
  return current;
}

export function getSessionToken(): string | null {
  return getStoredSession()?.sessionToken ?? null;
}

function persist(session: PersonaSession): void {
  current = session;
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  } catch {
    /* storage may be unavailable in some webviews — in-memory still works */
  }
}

/** Throws the token away and keeps who it belonged to. */
function dropToken(): void {
  const last = lastSession();
  if (last) persist({ ...last, sessionToken: '', expiresAt: 0 });
}

/** Forgets the session and who it was. */
export function clearSession(): void {
  current = null;
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    /* storage may be unavailable */
  }
}

function askForSignIn(reason: unknown): void {
  stopRestoring();
  oldestValidTicket = lastTicket + 1; // a try that hung does not overrule this answer
  noSilentTry = { reason };
  emit({ type: 'sign_in_needed', kind: reason instanceof AuthBlockedError ? reason.kind : null });
}

/** The server refused a token it had just handed out: only a person can help now. */
export function endSession(): void {
  dropToken();
  askForSignIn(new InvalidEntraTokenError());
}

/** Forget the session in this pane, and do not sign in again by itself. */
export function signOut(): void {
  clearSession();
  oldestValidTicket = lastTicket + 1;
  reExchangeInFlight = null;
  stopRestoring();
  noSilentTry = { reason: new SignedOutError() };
  try {
    sessionStorage.setItem(SIGNED_OUT_KEY, '1');
  } catch {
    /* in memory it still holds until the pane is reloaded */
  }
  void forgetEntraAccounts();
}

export function isSignedOut(): boolean {
  if (noSilentTry?.reason instanceof SignedOutError) return true;
  try {
    return sessionStorage.getItem(SIGNED_OUT_KEY) === '1';
  } catch {
    return false;
  }
}

/** Test-only: drops what is in memory WITHOUT touching sessionStorage — as a reload of the pane does. */
export function __resetSessionForTests(): void {
  stopRestoring();
  current = null;
  noSilentTry = null;
  reExchangeInFlight = null;
  lastTicket = 0;
  oldestValidTicket = 0;
}

/** ExchangeResponse with the back-compat optional `persona?: 'client'`
 *  discriminant resolved to a required value — only parseExchangeResponse
 *  produces this, so everything past the parse boundary can switch on persona
 *  without re-handling the optional wire form. */
type NormalizedExchangeResponse =
  | (Extract<ExchangeResponse, { persona?: 'client' }> & { persona: 'client' })
  | Extract<ExchangeResponse, { persona: 'tech' }>;

/** Validate the exchange 200 body against the ExchangeResponse contract and
 *  normalize the persona discriminant. Throws MalformedExchangeResponseError
 *  rather than letting a garbage body be stored as a session. */
function parseExchangeResponse(body: unknown): NormalizedExchangeResponse {
  if (!body || typeof body !== 'object') throw new MalformedExchangeResponseError();
  const b = body as Record<string, unknown>;
  if (
    typeof b.accessToken !== 'string' ||
    typeof b.expiresInSeconds !== 'number' ||
    !isExchangeUser(b.user)
  ) {
    throw new MalformedExchangeResponseError();
  }
  if (b.persona === 'tech') {
    if (!isPartnerRef(b.partner)) throw new MalformedExchangeResponseError();
    return {
      persona: 'tech',
      accessToken: b.accessToken,
      expiresInSeconds: b.expiresInSeconds,
      user: b.user,
      partner: b.partner,
    };
  }
  if (b.persona !== undefined && b.persona !== 'client') throw new MalformedExchangeResponseError();
  return {
    persona: 'client',
    accessToken: b.accessToken,
    expiresInSeconds: b.expiresInSeconds,
    user: b.user,
    org: b.org as ExchangeOrg | undefined,
    branding: b.branding as ExchangeBranding | undefined,
  };
}

function storeSession(res: NormalizedExchangeResponse, ticket: number): PersonaSession {
  if (ticket < oldestValidTicket) {
    const newer = getStoredSession();
    if (newer) return newer;
    throw new SignedOutError();
  }
  oldestValidTicket = ticket;
  const session: PersonaSession =
    res.persona === 'tech'
      ? {
          v: 2,
          persona: 'tech',
          sessionToken: res.accessToken,
          expiresAt: Date.now() + res.expiresInSeconds * 1000,
          user: res.user,
          partner: res.partner,
        }
      : {
          v: 2,
          persona: 'client',
          sessionToken: res.accessToken,
          expiresAt: Date.now() + res.expiresInSeconds * 1000,
          user: res.user,
          org: res.org ?? null,
          branding: res.branding ?? null,
        };
  persist(session);
  noSilentTry = null;
  stopRestoring();
  try {
    sessionStorage.removeItem(SIGNED_OUT_KEY);
  } catch {
    /* storage may be unavailable */
  }
  emit({ type: 'signed_in', session });
  return session;
}

/** Plan 1 error-code table → screen family (Pinned server contracts §1). */
const BLOCK_KINDS: Record<string, AuthBlockKind> = {
  tenant_not_provisioned: 'not_provisioned',
  not_enabled: 'not_provisioned',
  disabled: 'disabled',
  user_not_permitted: 'user_not_permitted',
  account_inactive: 'account_inactive',
  provisioning_failed: 'retryable',
  rate_limited: 'retryable',
  service_unavailable: 'retryable',
};

/** office-addin exchange `{error:'binding_denied', reason}` → block kind (Task 25). */
const BINDING_DENIED_KINDS: Record<string, AuthBlockKind> = {
  epoch_advanced: 'relink_required',
  revoked_relink: 'relink_required',
  user_inactive: 'access_revoked',
  membership_revoked: 'access_revoked',
};

const DEFAULT_EXCHANGE_PATH = '/client-ai/auth/exchange';
/** The persona-neutral endpoint the Outlook add-in signs in against (Task 20). */
const TECH_EXCHANGE_PATH = '/office-addin/auth/exchange';

/** Persona → exchange endpoint. Derived (not remembered from the last signIn)
 *  so a session RESTORED from sessionStorage — App's short-circuit never calls
 *  signIn — still re-exchanges against the endpoint that minted it: a tech
 *  session must never hit the client-ai exchange (worst case it would
 *  JIT-provision the technician as a portal user). */
function exchangePathForSession(session: PersonaSession | null): string {
  return session?.persona === 'tech' ? TECH_EXCHANGE_PATH : DEFAULT_EXCHANGE_PATH;
}

/** The exchange counts calls per address of an office over 5 minutes. One that does
 *  not say how long to wait (the one of Outlook, an older server) counts refused
 *  calls too: many panes that asked more often would keep everybody out, also those
 *  who click. */
const RATE_LIMIT_WINDOW_MS = 300_000;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

/** Retry-After, in seconds or as a date; 0 when absent or not readable. */
function retryAfterMs(res: Response): number {
  const value = res.headers.get('Retry-After')?.trim();
  if (!value) return 0;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return ms > 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : 0;
}

const EXCHANGE_TIMEOUT_MS = 30_000;

async function exchangeOnce(
  entraToken: string,
  fetchImpl: typeof fetch,
  exchangePath: string,
  ticket: number,
): Promise<PersonaSession> {
  // A connection that died does not always say so. Without a limit the sign-in screen would wait
  // for good, with its buttons off.
  const request = new AbortController();
  const limit = setTimeout(() => request.abort(), EXCHANGE_TIMEOUT_MS);
  let res: Response;
  let body: unknown = null;
  try {
    res = await fetchImpl(`${getApiBaseUrl()}${exchangePath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken: entraToken }),
      signal: request.signal,
    }).catch(() => {
      throw new NoConnectionError();
    });
    try {
      body = await res.json();
    } catch {
      /* non-JSON error body */
    }
    if (request.signal.aborted) throw new NoConnectionError();
  } finally {
    clearTimeout(limit);
  }
  if (res.ok) return storeSession(parseExchangeResponse(body), ticket);
  const code =
    body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
      ? (body as { error: string }).error
      : `http_${res.status}`;
  if (res.status === 401) throw new InvalidEntraTokenError();
  if (code === 'binding_denied') {
    const reason =
      body && typeof body === 'object' && typeof (body as { reason?: unknown }).reason === 'string'
        ? (body as { reason: string }).reason
        : '';
    throw new AuthBlockedError(BINDING_DENIED_KINDS[reason] ?? 'retryable', `binding_denied:${reason}`);
  }
  const kind = BLOCK_KINDS[code] ?? 'retryable';
  const refused = kind !== 'retryable' || res.status === 403;
  const asked = retryAfterMs(res);
  const windowMs = res.status === 429 && !asked ? RATE_LIMIT_WINDOW_MS : 0;
  throw new AuthBlockedError(kind, code, refused ? null : { retryAfterMs: asked || windowMs, windowMs });
}

export type SignInDeps = { entra?: EntraTokenDeps; fetchImpl?: typeof fetch };

export interface SignInOptions {
  interactive: boolean;
  /** "Use another account": let the person choose in the Microsoft window. Needs `interactive`. */
  chooseAccount?: boolean;
  /** Which exchange endpoint to hit. Defaults to '/client-ai/auth/exchange' (Word/Excel/PowerPoint unchanged). */
  exchangePath?: string;
}

export async function signIn(
  opts: SignInOptions,
  deps: SignInDeps = {},
): Promise<PersonaSession> {
  const exchangePath = opts.exchangePath ?? DEFAULT_EXCHANGE_PATH;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const entraDeps = deps.entra ?? defaultEntraTokenDeps;
  const getToken = opts.interactive ? getEntraTokenInteractive : getEntraTokenSilent;
  const ticket = ++lastTicket;
  const entraToken = await (opts.interactive && opts.chooseAccount
    ? getEntraTokenChooseAccount(entraDeps)
    : getToken(entraDeps));
  try {
    return await exchangeOnce(entraToken, fetchImpl, exchangePath, ticket);
  } catch (err) {
    if (err instanceof InvalidEntraTokenError) {
      // Stale cached Entra token: retry once from scratch (without a second choice of account).
      const freshToken = await getToken(entraDeps);
      return exchangeOnce(freshToken, fetchImpl, exchangePath, ticket);
    }
    throw err;
  }
}

let reExchangeInFlight: Promise<PersonaSession> | null = null;

/** A try that hangs (a connection that died in the computer's sleep) ends after this. */
const TRY_TIMEOUT_MS = 45_000;
const FIRST_PAUSE_MS = 2_000;
const LONGEST_PAUSE_MS = 120_000;
const LONGEST_RATE_LIMIT_PAUSE_MS = 3_600_000;
/** Signals come in groups: the focus and the visibility of a pane change together. */
const SIGNAL_GAP_MS = 1_000;

/** Any answer at all will do, so the page may not read it. */
async function serverAnswers(fetchImpl: typeof fetch): Promise<boolean> {
  try {
    await fetchImpl(`${getApiBaseUrl()}/health`, { mode: 'no-cors', cache: 'no-store' });
    return true;
  } catch {
    return false;
  }
}

/** One silent sign-in. Fails with ReconnectingError unless the answer refuses. */
async function silentTry(exchangePath: string, deps: SignInDeps): Promise<PersonaSession> {
  const attempt = (): Promise<PersonaSession> =>
    signIn({ interactive: false, exchangePath }, deps).catch((err: unknown) => {
      if (err instanceof AuthBlockedError) {
        throw err.temporary ? new ReconnectingError(err.temporary.retryAfterMs, err.temporary.windowMs) : err;
      }
      if (err instanceof NoConnectionError || err instanceof MalformedExchangeResponseError) {
        throw new ReconnectingError();
      }
      if (silentEntraFailure(err) === 'temporary') throw new ReconnectingError();
      throw err;
    });
  const startedAt = oldestValidTicket;
  try {
    return await attempt();
  } catch (err) {
    const answered =
      err instanceof AuthBlockedError ||
      err instanceof InvalidEntraTokenError ||
      err instanceof ReconnectingError ||
      err instanceof SignedOutError;
    if (answered || silentEntraFailure(err) === 'person') throw err;
    // Office could not do it. That counts only when the connection was there,
    // so ask once more after it is proven: it may have come back just now.
    if (!(await serverAnswers(deps.fetchImpl ?? fetch))) throw new ReconnectingError();
    if (oldestValidTicket !== startedAt) throw err; // somebody signed in or out meanwhile
    return attempt();
  }
}

function withTimeout(attempt: Promise<PersonaSession>): Promise<PersonaSession> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReconnectingError()), TRY_TIMEOUT_MS);
  });
  return Promise.race([attempt, timeout]).finally(() => clearTimeout(timer));
}

/** Plans the next try: after what the server asked for, plus a random and growing pause. */
function tryAgainLater({ retryAfterMs: serverPauseMs, windowMs }: ReconnectingError, deps: SignInDeps): void {
  const tries = restoring?.tries ?? 0;
  const first = restoring === null;
  stopRestoring();
  const growing = windowMs
    ? Math.min(LONGEST_RATE_LIMIT_PAUSE_MS, windowMs * 2 ** tries) * Math.random()
    : Math.min(LONGEST_PAUSE_MS, FIRST_PAUSE_MS * 2 ** tries) * (0.5 + Math.random() / 2);
  const pause = serverPauseMs + growing;
  const now = Date.now();
  restoring = {
    tries: tries + 1,
    failedAt: now,
    notBefore: now + serverPauseMs,
    timer: setTimeout(() => void startTry(deps).catch(() => {}), pause), // the outcome arrives as an event
  };
  if (first) emit({ type: 'reconnecting' });
}

function startTry(deps: SignInDeps): Promise<PersonaSession> {
  if (reExchangeInFlight) return reExchangeInFlight;
  const exchangePath = exchangePathForSession(lastSession());
  dropToken();
  const attempt: Promise<PersonaSession> = withTimeout(silentTry(exchangePath, deps))
    .catch((err: unknown) => {
      // A sign-out or a newer sign-in in the meantime has the last word.
      const newer = getStoredSession();
      if (newer) return newer;
      if (!noSilentTry) {
        if (err instanceof ReconnectingError) tryAgainLater(err, deps);
        else askForSignIn(err);
      }
      throw err;
    })
    .finally(() => {
      if (reExchangeInFlight === attempt) reExchangeInFlight = null;
    });
  reExchangeInFlight = attempt;
  return attempt;
}

/** The silent sign-in for a session that ran out or was refused, shared by
 *  everybody who asks at the same time. Only an answer that refuses ends it:
 *  the pane is told (`sign_in_needed`) and nobody tries again until somebody
 *  signs in. Without such an answer (no network, 429, 5xx) it goes on by itself
 *  after a pause, and until then everybody gets a ReconnectingError. `early`:
 *  there is a reason to believe in a connection now (online again, the pane has
 *  the focus), so do not wait for the pause — but for the server's own one.
 *  The exchange endpoint is derived from the last session's persona, also an
 *  expired one — never remembered from a prior signIn call, which a
 *  restored-from-storage session never made. */
export function reExchange(
  deps: SignInDeps = {},
  { early = false }: { early?: boolean } = {},
): Promise<PersonaSession> {
  if (noSilentTry) return Promise.reject(noSilentTry.reason);
  if (restoring && !reExchangeInFlight) {
    const now = Date.now();
    if (!early || now < restoring.notBefore) return Promise.reject(new ReconnectingError());
    const gap = restoring.failedAt + SIGNAL_GAP_MS - now;
    if (gap > 0) {
      clearTimeout(restoring.timer);
      restoring.timer = setTimeout(() => void startTry(deps).catch(() => {}), gap);
      return Promise.reject(new ReconnectingError());
    }
  }
  return startTry(deps);
}
