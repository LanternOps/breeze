import { scrollWithinNearest } from '@/lib/scrollWithin';
import { i18n } from '@/lib/i18n';
import type { TFunction } from 'i18next';
import { Trans, useTranslation } from 'react-i18next';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { isMfaRecoveryCode } from '@breeze/shared';
import { zodResolver } from '@hookform/resolvers/zod';
import ChangePasswordForm from './ChangePasswordForm';
import ConnectSsoCard from './ConnectSsoCard';
import MFASettings, { IssuedRecoveryCodes, type MfaEnableVerdict, type TotpRemovalProof } from './MFASettings';
import RemoteToolSettings from './RemoteToolSettings';
import TicketPushoverSettings from './TicketPushoverSettings';
import EmailNotificationSettings from './EmailNotificationSettings';
import ApproverDevicesSection from './ApproverDevicesSection';
import ThemingSettings from './ThemingSettings';
import CharacterKeyShortcutsSettings, { CHARACTER_KEY_SHORTCUTS_ANCHOR } from './CharacterKeyShortcutsSettings';
import { alternateReauthTier, pickReauthTier, type ReauthTier } from './StepUpPrompt';
import { mintStepUpGrant, StepUpMintError } from '../../lib/mfaStepUp';
import { totpEnrolledAfterPrimaryChange } from '../../lib/mfaFactorState';
import {
  apiGetMfaEnrollmentOptions,
  createPasskeyCredential,
  fetchWithAuth,
  getPasskeyCredential,
  useAuthStore,
} from '../../stores/auth';
import type { MfaMethod, PasskeyAuthenticationOptions, PasskeyRegistrationOptions, Tokens, UserPreferences } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { useAvatarBlobUrl } from '@/lib/avatarBlobCache';
import { formatNumber } from '@/lib/i18n/format';
import { ActionError, runAction } from '@/lib/runAction';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { ErrorState } from '../shared/states/ErrorState';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { Dialog } from '../shared/Dialog';
import {
  stashSsoReauthIntent,
  takeSsoReauthIntent,
  type SsoReauthIntent,
  type SsoReauthManageIntent,
} from '@/lib/ssoReauthIntent';
import { clearSsoReauthGrant, readSsoReauthGrant, stashSsoReauthGrant } from '@/lib/ssoReauthGrant';
import { replaceUrl } from '../../lib/replaceUrl';
import { useScrollToHash } from '../../lib/useScrollToHash';
import { UnsavedFormsContext, useUnsavedForms } from './unsavedForms';

/**
 * #4045: the API's two factor-management rejections that mean "the SSO re-auth
 * grant you hold (or do not hold) cannot confirm this" — see
 * SSO_REAUTH_REQUIRED_CODE / SSO_REAUTH_GRANT_EXPIRED_CODE in
 * apps/api/src/routes/auth/helpers.ts. Branch on the code, never the text.
 */
const SSO_REAUTH_MANAGE_DEAD_GRANT_CODES = new Set(['sso_reauth_required', 'sso_reauth_grant_expired']);

/** The section with the user's own notification cards. */
const NOTIFICATIONS_ANCHOR = 'notifications';
/** Sections that links from other places name in the hash. */
const LINKED_ANCHORS = [CHARACTER_KEY_SHORTCUTS_ANCHOR, NOTIFICATIONS_ANCHOR];

const createProfileSchema = (t: TFunction) => z.object({
  name: z.string().trim()
    .min(1, t('profilePage.nameIsRequired'))
    .max(255, t('profilePage.nameMustBeAtMost255Characters')),
});

const passkeyMfaStateSchema = z.discriminatedUnion('mfaEnabled', [
  z.object({ mfaEnabled: z.literal(true), mfaMethod: z.enum(['totp', 'sms', 'passkey']) }),
  z.object({ mfaEnabled: z.literal(false), mfaMethod: z.null() }),
]);

// The passkey change is already committed server-side when this runs, so a
// response without `mfaState` (an older API during a deploy) must not throw.
// The replacement session is still adopted. Only the badge update is skipped.
function adoptPasskeyMutationSession(generation: number, body: { tokens?: Tokens }) {
  const parsed = passkeyMfaStateSchema.safeParse(body);
  const mfaState = parsed.success ? parsed.data : null;
  const store = useAuthStore.getState();
  let adopted: boolean;
  if (mfaState) {
    adopted = store.commitMfaStateIfCurrent(generation, mfaState, body.tokens);
  } else if (body.tokens) {
    adopted = store.commitReissuedSessionIfCurrent(generation, body.tokens);
  } else {
    adopted = store.sessionGeneration === generation;
  }
  return { adopted, mfaState };
}

type ProfileFormValues = z.infer<ReturnType<typeof createProfileSchema>>;

type User = {
  id: string;
  name: string;
  email: string;
  avatarUrl?: string;
  mfaEnabled?: boolean;
  mfaMethod?: MfaMethod | null;
  // #4018: surfaced by GET /users/me. `false` means an SSO-provisioned account
  // with no password, which cannot satisfy the password step-up the MFA
  // enrollment endpoints normally demand. Absent = unknown → password road.
  hasPassword?: boolean;
  // #10650: an authenticator app is enrolled — as the primary, or as the
  // backup beside a primary passkey (GET /users/me). Absent = unknown, which
  // reads as "not enrolled" everywhere below (no authenticator proof offered).
  totpEnrolled?: boolean;
  // Last digits of the number that receives the codes, when the factor is SMS.
  phoneLast4?: string | null;
  preferences?: UserPreferences;
};

/**
 * #10650: a step-up grant the server validated but did NOT spend — the
 * confirm was refused for another reason (a mistyped code or password), so
 * the retry can present it again instead of asking for the passkey twice.
 * Bound to the session generation it was minted in (a re-login drops it) and
 * to its mint time: the server keeps grants for 300 s, so one held longer
 * than the reuse window is minted afresh rather than sent to die.
 */
type RetryableGrant = { grantId: string; sessionGeneration: number; mintedAt: number };

const GRANT_REUSE_WINDOW_MS = 4 * 60 * 1000;

function reusableGrant(grant: RetryableGrant | null, generation: number): RetryableGrant | null {
  return grant && grant.sessionGeneration === generation && Date.now() - grant.mintedAt < GRANT_REUSE_WINDOW_MS
    ? grant
    : null;
}

/**
 * Whether a refused request left its grant usable. Not when the server says
 * it spent the grant or refused it, and not after a server error: a 5xx can
 * come from past the point where the grant was consumed, and says nothing.
 */
function grantStillUsable(status: number, errorData: { error?: unknown; stepUpGrantConsumed?: unknown }): boolean {
  return status < 500
    && errorData.stepUpGrantConsumed !== true
    && errorData.error !== 'existing_factor_step_up_required';
}

type AvatarChange = { kind: 'replace'; file: File; previewUrl: string } | { kind: 'remove' };

const avatarMutationResponseSchema = z.object({ avatarUrl: z.string().nullable() });
const profileUpdateResponseSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  avatarUrl: z.string().nullable().optional(),
  mfaEnabled: z.boolean().optional(),
  mfaMethod: z.enum(['totp', 'sms', 'passkey']).nullable().optional(),
}).passthrough();

// Typed reason codes the SSO re-auth callback redirects back with
// (`/settings/profile?ssoReauthError=<code>`). Anything not listed falls back
// to the generic copy — the server is free to add codes without this going
// silent.
//
// NAMESPACED, matching ConnectSsoCard's `ssoLinkError`. A bare `error` param is
// a name every other feature on this page could reasonably claim, and this
// handler would toast SSO copy for any of them.
const SSO_REAUTH_ERROR_PARAM = 'ssoReauthError';
const SSO_REAUTH_ERROR_KEYS: Record<string, string> = {
  // The IdP answered without honouring prompt=login / max_age=0, so nothing was
  // actually re-verified. This is the one an admin can fix, so it says so.
  reauth_not_fresh: 'profilePage.ssoReauthNotFresh',
  identity_mismatch: 'profilePage.ssoReauthIdentityMismatch',
  session_invalid: 'profilePage.ssoReauthSessionInvalid',
  password_set: 'profilePage.ssoReauthPasswordSet',
  reauth_unavailable: 'profilePage.ssoReauthUnavailable',
  // Reached when the provider is disabled, or its config_version is bumped by
  // an admin edit mid-flight — both now land here instead of on /login.
  provider_inactive: 'profilePage.ssoReauthProviderInactive',
  config_changed: 'profilePage.ssoReauthConfigChanged',
  email_unverified: 'profilePage.ssoReauthEmailUnverified',
  // #8862: the IdP's id_token failed verification (signature/issuer/expiry).
  // The API logs the token's timing claims, so the copy points there.
  idp_verify_failed: 'profilePage.ssoReauthIdpVerifyFailed',
};

/**
 * #4050: `enroll_first_factor` SSO re-auth grants live 300s, which a
 * scan-QR-then-type-the-code flow can outlive. The API answers that one
 * failure with a distinct `enrollment_grant_expired` code (see
 * ENROLLMENT_GRANT_EXPIRED_CODE in apps/api/src/routes/auth/helpers.ts)
 * instead of the opaque `invalid_credentials` every other step-up rejection
 * shares, so the panel can say "start over" rather than leaving the user
 * re-typing a code that was never the problem.
 *
 * Mapped to the page's own already-translated copy rather than rendered from
 * the response: the API message is English-only, and this page is shipped in
 * eight locales. Any OTHER code still falls through to the server's string,
 * which is deliberate — those messages (throttles, step-up rejections) carry
 * detail the client cannot reconstruct (#4746).
 */
const ENROLLMENT_GRANT_EXPIRED_CODE = 'enrollment_grant_expired';

/** Reads and CONSUMES `?ssoReauthError=<code>` from the query string.
 *
 *  Stripping is not cosmetic: `showToast` has no dedupe by design, so a handler
 *  that leaves the param in place re-toasts on every reload and on every shared
 *  link — and, because react-i18next swaps `t`'s identity once its resources
 *  finish loading, fires TWICE on a single page load. Consuming the param makes
 *  the effect idempotent regardless of how often it runs. Same pattern as
 *  M365MailboxCard's `ticketMailbox`. The fragment and every other query param
 *  are preserved — only ours is removed. */
function takeSsoReauthErrorFromQuery(): string | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const code = params.get(SSO_REAUTH_ERROR_PARAM);
  if (!code) return null;
  params.delete(SSO_REAUTH_ERROR_PARAM);
  const qs = params.toString();
  replaceUrl(`${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`);
  return code;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Reads and CONSUMES the `#ssoReauthGrant=<id>` fragment the SSO callback
 *  redirects back with. The grant is single-use, so the fragment is stripped in
 *  the same tick it is read: leaving it in the address bar invites a confusing
 *  second attempt against a proof that has already been spent (a reload would
 *  replay it and fail). The query string is preserved — only the fragment is
 *  ours to clear. */
function takeSsoReauthGrantFromHash(): string | null {
  if (typeof window === 'undefined') return null;
  const match = /^#ssoReauthGrant=(.+)$/.exec(window.location.hash);
  if (!match) return null;
  let grantId: string | null;
  try {
    grantId = decodeURIComponent(match[1]);
  } catch {
    grantId = null;
  }
  replaceUrl(`${window.location.pathname}${window.location.search}`);
  // A hand-edited or mangled fragment is not a grant: the server would 400 it
  // ("Invalid UUID") and the user would see that raw. Ignore it.
  return grantId && UUID_RE.test(grantId) ? grantId : null;
}

type PasskeySummary = {
  id: string;
  name: string;
  createdAt?: string;
  lastUsedAt?: string | null;
};

const ALLOWED_AVATAR_MIMES = ['image/png', 'image/jpeg', 'image/webp'];
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${formatNumber(n / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} KB`;
  return `${formatNumber(n / (1024 * 1024), { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`;
}

function formatPasskeyDate(value?: string | null): string {
  if (!value) return 'Never';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

type ProfilePageProps = {
  initialUser?: User;
};

export default function ProfilePage({ initialUser }: ProfilePageProps) {
  const { t } = useTranslation('settings');
  const [user, setUser] = useState<User | null>(initialUser ?? null);
  const [isLoadingUser, setIsLoadingUser] = useState(!initialUser);
  // Without the account there is nothing true to say about its sign-in factors.
  const [userLoadError, setUserLoadError] = useState<LoadError | null>(null);
  // The sign-in ended: the redirect is on its way and there is no account to show.
  const [sessionEnded, setSessionEnded] = useState(false);
  const [profileError, setProfileError] = useState<string | undefined>();
  const [profileSuccess, setProfileSuccess] = useState<string | undefined>();
  const [tourResetMsg, setTourResetMsg] = useState<string | undefined>();
  const [passwordError, setPasswordError] = useState<string | undefined>();
  const [passwordSuccess, setPasswordSuccess] = useState<string | undefined>();
  const [mfaError, setMfaError] = useState<string | undefined>();
  const [mfaSuccess, setMfaSuccess] = useState<string | undefined>();
  const [qrCodeDataUrl, setQrCodeDataUrl] = useState<string | undefined>();
  // #5319: the setup response already carries the base32 secret; keep it so the
  // enrollment panel can offer manual entry beside the QR image.
  const [totpSecret, setTotpSecret] = useState<string | undefined>();
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | undefined>();
  const [passkeys, setPasskeys] = useState<PasskeySummary[]>([]);
  const [passkeyName, setPasskeyName] = useState('');
  const [passkeyPassword, setPasskeyPassword] = useState('');
  const [passkeyFactorCode, setPasskeyFactorCode] = useState('');
  const [usePasskeyRecovery, setUsePasskeyRecovery] = useState(false);
  const [passkeyError, setPasskeyError] = useState<string | undefined>();
  const [passkeySuccess, setPasskeySuccess] = useState<string | undefined>();
  const [isLoadingPasskeys, setIsLoadingPasskeys] = useState(false);
  const [isAddingPasskey, setIsAddingPasskey] = useState(false);
  // SR2-20: an account that already holds an MFA factor (TOTP/SMS/another
  // passkey) must present a fresh existing-factor step-up grant before it may
  // add another. The FIRST submit never carries one — the server 403s
  // `existing_factor_step_up_required` and THIS reveals the step-up step,
  // rather than the raw error code dead-ending the card (sweep G4-7).
  const [passkeyStepUpNeeded, setPasskeyStepUpNeeded] = useState(false);
  const [passkeyStepUpCode, setPasskeyStepUpCode] = useState('');
  const [editingPasskeyId, setEditingPasskeyId] = useState<string | null>(null);
  const [editingPasskeyName, setEditingPasskeyName] = useState('');
  const [mutatingPasskeyId, setMutatingPasskeyId] = useState<string | null>(null);
  const [passkeyDialog, setPasskeyDialog] = useState<{ kind: 'add' } | { kind: 'recovery'; codes: string[] } | { kind: 'delete'; passkey: PasskeySummary } | null>(null);
  const [passkeyDeleteRetryGrant, setPasskeyDeleteRetryGrant] = useState<{ passkeyId: string; grantId: string; sessionGeneration: number } | null>(null);
  const [isUpdatingProfile, setIsUpdatingProfile] = useState(false);
  const [isChangingPassword, setIsChangingPassword] = useState(false);
  const [mfaLoading, setMfaLoading] = useState(false);
  // #4018: the SSO re-auth grant picked up from the redirect fragment. Held for
  // the rest of the enrollment flow because /mfa/setup consumes it
  // non-destructively and the terminal /mfa/enable burns it — one IdP
  // round-trip covers both calls.
  //
  // #8862: mirrored into sessionStorage (`lib/ssoReauthGrant.ts`) so a second
  // mount of this page — which no longer has the fragment — can pick it back
  // up. Never call the raw setter to drop it: `dropSsoReauthGrant` clears both
  // halves, so a spent or dead grant can never be restored by a later mount.
  const [ssoReauthGrantId, setSsoReauthGrantId] = useState<string | null>(null);
  const dropSsoReauthGrant = useCallback(() => {
    setSsoReauthGrantId(null);
    clearSsoReauthGrant();
  }, []);
  // One routing pass per component instance. A real remount gets a fresh ref
  // (and so restores from the stash); React StrictMode's dev-only effect replay
  // keeps the ref, so it cannot re-fire /mfa/setup on the TOTP road.
  const ssoGrantRoutedRef = useRef(false);
  const [ssoSetupReady, setSsoSetupReady] = useState(false);
  const [isStartingSsoReauth, setIsStartingSsoReauth] = useState(false);
  // #4055: this page load IS the return leg of a round-trip the PASSKEY card
  // started, so the passkey card — not the TOTP one — is where the user must be
  // put down. Distinct from `hasSsoReauthGrant`, which only says a grant is in
  // hand and stays true for the rest of the flow: this fires the one-shot
  // "bring the card to the user" landing and then stops mattering.
  // #4045: 'delete' is the same landing for the delete-passkey action, which
  // puts the user on a Delete action instead of the name field.
  const [passkeyReauthReturn, setPasskeyReauthReturn] = useState<'add' | 'delete' | null>(null);
  // #9007: the same one-shot landing for the Approval-security register form.
  const [approverReauthReturn, setApproverReauthReturn] = useState(false);
  const passkeyNameRef = useRef<HTMLInputElement | null>(null);
  // #4045: the management view (recovery codes / disable) the user left from
  // for the IdP, to be reopened on return.
  const [mfaResumeView, setMfaResumeView] = useState<'recovery' | 'disable' | 'remove-totp' | undefined>();
  const passkeyLandingDone = useRef(false);
  // #10650: authenticator app as a backup beside a passkey.
  // `totpAllowed`: live policy, read once for the one state it decides (a
  // passkey primary with no authenticator yet). Unknown = offer the flow.
  const [totpAllowed, setTotpAllowed] = useState<boolean | undefined>();
  const [smsAllowed, setSmsAllowed] = useState<boolean | undefined>();
  const totpPolicyRequested = useRef(false);
  const [totpBackupGrant, setTotpBackupGrant] = useState<RetryableGrant | null>(null);
  const [totpRemoveGrant, setTotpRemoveGrant] = useState<RetryableGrant | null>(null);
  // "Use authenticator app instead" on the add-passkey and delete-passkey prompts.
  const [passkeyStepUpUseTotp, setPasskeyStepUpUseTotp] = useState(false);
  const [passkeyDeleteUseTotp, setPasskeyDeleteUseTotp] = useState(false);

  const [avatarChange, setAvatarChange] = useState<AvatarChange | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const profileSavingRef = useRef(false);
  const updateAuthUser = useAuthStore((s) => s.updateUser);

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors, isSubmitting, isDirty }
  } = useForm<ProfileFormValues>({
    resolver: zodResolver(createProfileSchema(t)),
    defaultValues: {
      name: user?.name ?? '',
    }
  });

  const { register: registerForm } = useUnsavedForms({ dirty: isDirty || avatarChange !== null });

  const isProfileLoading = useMemo(() => isUpdatingProfile || isSubmitting, [isUpdatingProfile, isSubmitting]);
  const resolvedAvatarUrl = useAvatarBlobUrl(user?.avatarUrl ?? null);
  const previewAvatarUrl = avatarChange?.kind === 'remove'
    ? ''
    : avatarChange?.kind === 'replace'
      ? avatarChange.previewUrl
      : resolvedAvatarUrl ?? '';
  const canRemoveAvatar = Boolean(user?.avatarUrl && avatarChange?.kind !== 'remove');

  const fetchUser = useCallback(async () => {
    try {
      setIsLoadingUser(true);
      setSessionEnded(false);
      const response = await fetchWithAuth('/users/me');
      if (!response.ok) {
        if (response.status === 401) {
          setSessionEnded(true);
          void navigateTo('/login', { replace: true });
          return;
        }
        setUserLoadError(loadErrorFromStatus(response.status, await response.json().catch(() => null)));
        return;
      }
      const userData = await response.json();
      setUser(userData);
      setUserLoadError(null);
      reset({ name: userData.name ?? '' });
    } catch (err) {
      const loadError = loadErrorFromThrown(err);
      if (!loadError) setSessionEnded(true);
      setUserLoadError(loadError);
    } finally {
      setIsLoadingUser(false);
    }
  }, [reset]);

  useEffect(() => {
    if (!initialUser) void fetchUser();
  }, [initialUser, fetchUser]);

  // The sections are drawn once the user is known. `#ssoReauthGrant=` is no
  // anchor and stays the business of the SSO effect below.
  useScrollToHash(LINKED_ANCHORS, Boolean(user) && !isLoadingUser);

  const loadPasskeys = useCallback(async () => {
    try {
      setIsLoadingPasskeys(true);
      const response = await fetchWithAuth('/auth/passkeys');
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error ?? errorData.message ?? t('profilePage.failedToLoadPasskeys'));
      }
      const data = await response.json();
      setPasskeys(Array.isArray(data) ? data : data.passkeys ?? []);
    } catch (error) {
      setPasskeyError(error instanceof Error ? error.message : t('profilePage.failedToLoadPasskeys'));
    } finally {
      setIsLoadingPasskeys(false);
    }
  }, []);

  useEffect(() => {
    loadPasskeys();
  }, [loadPasskeys]);

  const clearMessages = useCallback(() => {
    setProfileError(undefined);
    setProfileSuccess(undefined);
  }, []);

  const handleProfileSubmit = async (values: ProfileFormValues) => {
    if (profileSavingRef.current) return;
    profileSavingRef.current = true;
    let avatarChangeSaved = false;
    clearMessages();
    try {
      setIsUpdatingProfile(true);
      if (avatarChange) {
        const avatar = await runAction<z.infer<typeof avatarMutationResponseSchema>>({
          request: () => {
            if (avatarChange.kind === 'remove') {
              return fetchWithAuth('/users/me/avatar', { method: 'DELETE' });
            }
            const body = new FormData();
            body.append('file', avatarChange.file);
            return fetchWithAuth('/users/me/avatar', { method: 'POST', body });
          },
          errorFallback: avatarChange.kind === 'replace'
            ? t('profilePage.failedToUploadAvatar')
            : t('profilePage.failedToRemoveAvatar'),
          parseSuccess: (data) => avatarMutationResponseSchema.parse(data),
          suppressErrorToast: () => true,
          onUnauthorized: () => { void navigateTo('/login', { replace: true }); },
        });
        const avatarUrl = avatar.avatarUrl;
        avatarChangeSaved = true;
        setUser((prev) => prev ? { ...prev, avatarUrl: avatarUrl ?? undefined } : prev);
        updateAuthUser({ avatarUrl: avatarUrl ?? undefined });
        setAvatarChange(null);
      }

      const updatedUser = await runAction<z.infer<typeof profileUpdateResponseSchema>>({
        request: () => fetchWithAuth('/users/me', {
          method: 'PATCH',
          body: JSON.stringify({ name: values.name.trim() }),
        }),
        errorFallback: t('profilePage.failedToUpdateProfile'),
        parseSuccess: (data) => profileUpdateResponseSchema.parse(data),
        suppressErrorToast: () => true,
        onUnauthorized: () => { void navigateTo('/login', { replace: true }); },
      });
      const { avatarUrl: responseAvatarUrl, ...updatedUserFields } = updatedUser;
      const avatarUpdate = responseAvatarUrl === undefined
        ? {}
        : { avatarUrl: responseAvatarUrl ?? undefined };
      setUser(prev => (prev ? {
        ...prev,
        ...updatedUserFields,
        ...avatarUpdate,
        ...(updatedUser.mfaEnabled === false ? { mfaMethod: null } : {}),
      } : { ...updatedUserFields, ...avatarUpdate }));
      updateAuthUser({ name: updatedUser.name, ...avatarUpdate });
      reset({
        name: updatedUser.name ?? '',
      });
      setProfileSuccess(t('profilePage.profileUpdatedSuccessfully'));
    } catch (error) {
      if (error instanceof ActionError && error.status === 401) return;
      const message = error instanceof Error ? error.message : t('profilePage.failedToUpdateProfile');
      setProfileError(avatarChangeSaved
        ? t('profilePage.avatarSavedButNameUpdateFailed', { error: message })
        : message);
    } finally {
      profileSavingRef.current = false;
      setIsUpdatingProfile(false);
    }
  };

  const validateAvatarFile = useCallback((file: File): string | null => {
    if (!ALLOWED_AVATAR_MIMES.includes(file.type)) {
      return t('profilePage.unsupportedAvatarType');
    }
    if (file.size > MAX_AVATAR_BYTES) {
      return t('profilePage.avatarTooLarge', { max: formatBytes(MAX_AVATAR_BYTES) });
    }
    if (file.size === 0) {
      return t('profilePage.fileIsEmpty');
    }
    return null;
  }, [t]);

  const selectAvatarFile = useCallback((file: File) => {
    if (profileSavingRef.current) return;
    clearMessages();
    const err = validateAvatarFile(file);
    if (err) {
      setProfileError(err);
      return;
    }
    setAvatarChange({ kind: 'replace', file, previewUrl: URL.createObjectURL(file) });
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [clearMessages, validateAvatarFile]);

  const handleAvatarRemove = useCallback(() => {
    if (profileSavingRef.current) return;
    clearMessages();
    setAvatarChange({ kind: 'remove' });
  }, [clearMessages]);

  const handleAvatarUndo = useCallback(() => {
    if (profileSavingRef.current) return;
    clearMessages();
    setAvatarChange(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [clearMessages]);

  const handleAvatarFilePicked = useCallback((evt: React.ChangeEvent<HTMLInputElement>) => {
    const file = evt.target.files?.[0];
    if (file) selectAvatarFile(file);
  }, [selectAvatarFile]);

  const handleAvatarDrop = useCallback((evt: React.DragEvent<HTMLDivElement>) => {
    evt.preventDefault();
    setIsDragging(false);
    const file = evt.dataTransfer.files?.[0];
    if (file) selectAvatarFile(file);
  }, [selectAvatarFile]);

  useEffect(() => () => {
    if (avatarChange?.kind === 'replace') URL.revokeObjectURL(avatarChange.previewUrl);
  }, [avatarChange]);

  const handlePasswordChange = async (values: {
    currentPassword: string;
    newPassword: string;
    confirmPassword: string;
  }) => {
    setPasswordError(undefined);
    setPasswordSuccess(undefined);
    try {
      setIsChangingPassword(true);
      // runaction-exempt: inline-feedback handler. Failures land in `passwordError`, which the
      // password card renders verbatim (server `message` first) so throttles and
      // step-up rejections stay distinguishable from a mistyped password (#4746).
      const response = await fetchWithAuth('/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({
          currentPassword: values.currentPassword,
          newPassword: values.newPassword
        })
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.message ?? t('profilePage.failedToChangePassword'));
      }

      setPasswordSuccess(t('profilePage.passwordChangedSuccessfully'));
    } catch (error) {
      setPasswordError(error instanceof Error ? error.message : t('profilePage.failedToChangePassword'));
    } finally {
      setIsChangingPassword(false);
    }
  };

  // The enrollment endpoints accept EITHER proof (#4018): a password, or an
  // SSO re-auth grant for an account that has no password. Exactly one is sent.
  const requestMfaSetup = useCallback(
    async (proof: { currentPassword: string } | { ssoReauthGrantId: string }): Promise<boolean> => {
      setMfaError(undefined);
      setMfaSuccess(undefined);
      // Clear any QR code from a prior aborted attempt before issuing a new one.
      setQrCodeDataUrl(undefined);
      try {
        setMfaLoading(true);
        // runaction-exempt: inline-feedback handler. Failures land in `mfaError` and the QR code is
        // cleared, so a failed setup can never leave a stale secret on screen.
        const response = await fetchWithAuth('/auth/mfa/setup', {
          method: 'POST',
          body: JSON.stringify(proof)
        });

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          if (errorData.code === ENROLLMENT_GRANT_EXPIRED_CODE) {
            // #4050: the grant the server just rejected is dead. Dropping it is what
          // turns the API's `reauthUrl` affordance into a button the user can
          // actually press: `hasSsoReauthGrant` gates MFASettings'
          // `mfa-sso-reauth-retry` and the passkey card's `passkey-sso-reauth`,
          // so without this the banner says "verify again" while the only
          // visible control replays the same dead proof — a worse dead end than
          // the "Invalid credentials" copy this code replaced. Deliberately NOT
          // clearing `ssoSetupReady`: the enrollment view should stay put and
          // swap its submit button, not collapse to the status card.
            dropSsoReauthGrant();
            throw new Error(t('profilePage.ssoReauthProofExpired'));
          }
          throw new Error(
            errorData.error ?? errorData.message ?? t('profilePage.failedToStartMfaHttp', { status: response.status })
          );
        }

        const data = await response.json();
        setQrCodeDataUrl(data.qrCodeDataUrl);
        setTotpSecret(typeof data.secret === 'string' ? data.secret : undefined);
        return true;
      } catch (error) {
        setMfaError(error instanceof Error ? error.message : t('profilePage.failedToStartMFASetup'));
        return false;
      } finally {
        setMfaLoading(false);
      }
    },
    [t, dropSsoReauthGrant]
  );

  const handleMfaRequestSetup = (currentPassword: string): Promise<boolean> =>
    requestMfaSetup({ currentPassword });

  // #4018, ONE source of truth for both enrollment roads on this page (TOTP via
  // MFASettings, passkeys via the card below). `undefined` is UNKNOWN — a
  // session persisted before /users/me carried the field — and must keep the
  // password road, which is the fail-safe direction: the server rejects a wrong
  // password, whereas wrongly hiding the prompt strands a password user.
  const isPasswordless = user?.hasPassword === false;
  // The grant is minted by the SSO re-auth callback and held here (mirrored to
  // sessionStorage for remounts, #8862). Both
  // register/options (validate, non-consuming) and register/verify (consume)
  // take the SAME id, so one IdP round-trip installs exactly one factor —
  // whichever road spends it first.
  const hasSsoReauthGrant = ssoReauthGrantId !== null;

  // SR2-20: mirrors the server gate (`userHasStrongerReauthFactor`) — prove
  // whichever existing factor is strongest. `passkeys` here is the account's
  // OWN prior passkeys (a passkey being added right now cannot prove itself).
  const basePasskeyStepUpTier: ReauthTier = useMemo(
    () => pickReauthTier(passkeys.length, user?.mfaMethod ?? null, user?.totpEnrolled),
    [passkeys.length, user?.mfaMethod, user?.totpEnrolled],
  );
  // #10650: "Use authenticator app instead" — the way a user who lost the
  // passkey and signed in with the authenticator proves the existing factor.
  const passkeyStepUpAlternate = alternateReauthTier(passkeys.length, user?.mfaMethod ?? null, user?.totpEnrolled);
  const passkeyStepUpTier: ReauthTier = passkeyStepUpUseTotp && passkeyStepUpAlternate === 'totp'
    ? 'totp'
    : basePasskeyStepUpTier;
  const deletePasskeyMethod = user?.mfaMethod
    ?? (user?.mfaEnabled ? 'totp' : passkeys.length > 0 ? 'passkey' : null);
  const deletePasskeyTotpAvailable = deletePasskeyMethod === 'passkey' && user?.totpEnrolled === true;
  const deletePasskeyUsesTotp = deletePasskeyTotpAvailable && passkeyDeleteUseTotp;

  // #10650: the live policy decides between "Not set up" and "Not available"
  // for a passkey primary with no authenticator — and nothing else, so it is
  // read only in that state, once. A failure leaves it unknown: the add flow
  // is offered and `/auth/mfa/setup` answers 403 if the policy says no.
  // Somebody who signs in with SMS codes needs it too: without SMS in the policy
  // no code can be sent, so the factor cannot be turned off here.
  const needsMethodPolicy = user?.mfaEnabled === true
    && (user.mfaMethod === 'sms' || (user.mfaMethod === 'passkey' && user.totpEnrolled !== true));
  useEffect(() => {
    if (!needsMethodPolicy || totpPolicyRequested.current) return;
    totpPolicyRequested.current = true;
    void (async () => {
      try {
        const result = await apiGetMfaEnrollmentOptions();
        if (result.success) {
          setTotpAllowed(result.options.allowedMethods.totp);
          setSmsAllowed(result.options.allowedMethods.sms);
        }
      } catch {
        // Unknown — see above.
      }
    })();
  }, [needsMethodPolicy]);

  // Consume an `#ssoReauthGrant=<id>` handed back by the SSO callback: the user
  // has just re-proved their identity at the IdP. The fragment is stripped as
  // it is read, so it can only ever be seen by the first mount.
  //
  // #8862: a SECOND mount of the page (reload, soft navigation back, an island
  // re-hydrating) used to find no fragment and drop the grant on the floor — the
  // passkey card then fell back to "Verify with your identity provider" and the
  // round-trip the user just finished was wasted. The grant and the intent that
  // routed it are now stashed together on arrival and restored here when the
  // fragment is absent. The stash is removed wherever the grant is spent or
  // rejected (`dropSsoReauthGrant`), expires before the server's 300 s TTL, and
  // is bound to the signed-in user; the server still validates every use.
  //
  // #4055: BOTH the TOTP card and the passkey card start the same round-trip
  // and the callback returns everyone to the same fragment, so the return leg
  // has to be told which card to go back to. It used to run /mfa/setup
  // unconditionally, which dropped a user who wanted a PASSKEY onto the TOTP QR
  // screen and minted a TOTP secret nobody asked for — one that then sits in
  // Redis under `mfa:setup:<userId>` until its TTL expires, because only the
  // TOTP confirm step clears it.
  useEffect(() => {
    if (ssoGrantRoutedRef.current) return;
    const fragmentGrantId = takeSsoReauthGrantFromHash();
    // Consumed unconditionally, grant or not: an error return
    // (`?ssoReauthError=`) has nothing to route, and an intent left behind
    // would misroute the NEXT round-trip instead.
    const takenIntent = takeSsoReauthIntent();
    // The persisted auth store is the live page's only source at this point
    // (`<ProfilePage client:load />` has no initialUser, and /users/me is still
    // in flight); `initialUser` covers callers that pass the user in.
    const viewerId = useAuthStore.getState().user?.id ?? initialUser?.id ?? null;
    let grantId: string;
    let intent: SsoReauthIntent | null;
    if (fragmentGrantId) {
      grantId = fragmentGrantId;
      intent = takenIntent;
      stashSsoReauthGrant(grantId, intent, viewerId);
    } else {
      const restored = readSsoReauthGrant(viewerId);
      if (!restored) return;
      // Replaying the routing is what a remount needs: the passkey card is
      // landed on again, a management view reopened, and the TOTP road
      // re-issues /mfa/setup (non-consuming) because the QR the first mount
      // showed died with it.
      ({ grantId, intent } = restored);
    }
    ssoGrantRoutedRef.current = true;
    setSsoReauthGrantId(grantId);
    // #4045: a factor-MANAGEMENT trip. The grant stands in for the password on
    // that one action; nothing is spent here — the user still has to supply
    // the existing-factor proof on the view they are put back on.
    if (intent === 'recovery_codes') {
      setMfaResumeView('recovery');
      return;
    }
    if (intent === 'disable_mfa') {
      setMfaResumeView('disable');
      return;
    }
    if (intent === 'remove_totp') {
      setMfaResumeView('remove-totp');
      return;
    }
    if (intent === 'approver_device') {
      // #9007: no /mfa/setup either. The approver section exchanges this grant
      // at POST /authenticator/register-grant when the user clicks Register.
      setApproverReauthReturn(true);
      return;
    }
    if (intent === 'delete_passkey') {
      setPasskeySuccess(t('profilePage.deletePasskeySsoVerified'));
      setPasskeyReauthReturn('delete');
      return;
    }
    if (intent === 'passkey') {
      // Deliberately NO /mfa/setup here. The passkey road spends the same grant
      // on register/options + register/verify, which the card below already
      // knows how to do once `hasSsoReauthGrant` is true.
      setPasskeyReauthReturn('add');
      setPasskeyName('');
      setPasskeyDialog({ kind: 'add' });
      return;
    }
    // `null` (nothing recorded — storage blocked, or a link from before #4055)
    // keeps the historical TOTP road rather than stranding the user on a page
    // where neither card does anything.
    void requestMfaSetup({ ssoReauthGrantId: grantId }).then((ok) => {
      // Only open the QR view when the server actually issued a secret. On
      // failure the error banner is already set and the user stays on the
      // status card, which is where the retry button lives.
      if (ok) setSsoSetupReady(true);
    });
    // Empty deps ON PURPOSE: `requestMfaSetup` is deliberately excluded so a
    // re-created callback identity can never re-fire this; the routed ref
    // makes it one pass per mounted instance regardless.
  }, []);

  // #4055: the IdP trip is a full-page navigation, so the browser puts the user
  // back at the TOP of a long settings page while the passkey card they left
  // from sits below the fold. Routing them back to it means actually taking
  // them there. Focus does the same job for keyboard and screen-reader users,
  // lands on the next action or field.
  //
  // The callback ref handles scroll/focus whether the profile card mounts
  // before or after the SSO return state arrives.
  const passkeyCardRef = useCallback((node: HTMLDivElement | null) => {
    if (!node || !passkeyReauthReturn || passkeyLandingDone.current) return;
    passkeyLandingDone.current = true;
    scrollWithinNearest(node, { block: 'start', behavior: 'smooth' });
    if (passkeyReauthReturn === 'delete') {
      node.querySelector<HTMLButtonElement>('[data-testid="passkey-delete"]')?.focus();
    }
  }, [passkeyReauthReturn]);

  useEffect(() => {
    if (passkeyDialog?.kind === 'add' && passkeyReauthReturn === 'add') {
      passkeyNameRef.current?.focus();
    }
  }, [passkeyDialog, passkeyReauthReturn]);

  // Surface the callback's failure codes
  // (`/settings/profile?ssoReauthError=<code>`), exactly once.
  //
  // Mount-only, and the param is consumed as it is read. Both matter: this used
  // to depend on `[t]`, and react-i18next hands back a NEW `t` identity once its
  // resources finish loading async, so the effect re-ran and — showToast having
  // no dedupe — the user saw the same error toast twice. Leaving the param in
  // the URL also re-toasted on every reload, forever.
  useEffect(() => {
    const code = takeSsoReauthErrorFromQuery();
    if (!code) return;
    const key = SSO_REAUTH_ERROR_KEYS[code];
    // An unrecognized code must still say SOMETHING — a silent no-op here would
    // leave the user staring at an unchanged page after a failed IdP trip.
    showToast({
      type: 'error',
      message: key ? t(/* i18n-dynamic */ key) : t('profilePage.ssoReauthFailed'),
    });
    // Empty deps ON PURPOSE — see above. `t` is read at first render, which is
    // the correct language for a toast fired at mount. No eslint-disable here:
    // this repo's web eslint config carries no react-hooks plugin, so a
    // directive for `exhaustive-deps` is itself an error ("Definition for rule
    // ... was not found") and fails the Lint job.
  }, []);

  // #4055: `intent` is the CARD this trip started from. Every scrap of React
  // state dies at the navigation below and the callback's return URL is minted
  // server-side, so the only way the return leg can know where to put the user
  // down is to write it somewhere that survives the trip.
  const handleSsoReauthStart = async (intent: SsoReauthIntent) => {
    setMfaError(undefined);
    setMfaSuccess(undefined);
    setIsStartingSsoReauth(true);
    try {
      const body = await runAction<{ authUrl: string }>({
        request: () => fetchWithAuth('/sso/reauth/start', { method: 'POST' }),
        errorFallback: t('profilePage.couldNotStartIdentityProviderVerification'),
      });
      if (body?.authUrl) {
        // Recorded only once there is somewhere to go: a failed start never
        // leaves the page, so writing it earlier would just leave a stale value
        // for a trip that did not happen.
        stashSsoReauthIntent(intent);
        // #8862: any grant still stashed belongs to an earlier trip. Drop it so
        // this trip's return — success or error — can only ever see its own.
        clearSsoReauthGrant();
        // External IdP URL — a full-page navigation, not the SPA router (which
        // rejects an off-origin path as an open redirect).
        window.location.assign(body.authUrl);
        return;
      }
      // 200 with no authUrl: nothing to navigate to, and runAction saw a
      // success. Say so rather than leaving the button spinning silently.
      showToast({ type: 'error', message: t('profilePage.couldNotStartIdentityProviderVerification') });
      setIsStartingSsoReauth(false);
    } catch {
      // runAction already toasted the failure.
      setIsStartingSsoReauth(false);
    }
  };

  /**
   * #4413: returns FALSE when the write was rejected. MFASettings keeps the QR
   * view (and the password behind it) open on `false`, so a mistyped code costs
   * one retry instead of a whole re-enrollment against a fresh secret.
   */
  const handleMfaEnable = async (code: string, currentPassword: string): Promise<MfaEnableVerdict> => {
    setMfaError(undefined);
    setMfaSuccess(undefined);
    // #10650: from a passkey primary this adds the authenticator as a BACKUP.
    // The server demands a fresh `add_factor` grant proving the passkey, and
    // answers with no recovery codes (the account keeps its set). Which road
    // the server took is read from its answer below, not assumed from this.
    const addingBackup = user?.mfaEnabled === true && user.mfaMethod === 'passkey';
    try {
      setMfaLoading(true);
      // Mirror the setup call: send whichever proof this account actually has.
      // A passwordless account with no grant left has NOTHING to send, and the
      // server answers `enrollment_proof_required`. MFASettings withholds the
      // submit in that state (it shows the IdP re-verify CTA instead), so this
      // is the belt-and-braces half of the same rule.
      if (!currentPassword && !ssoReauthGrantId && isPasswordless) {
        setMfaError(t('profilePage.ssoReauthProofExpired'));
        return false;
      }
      const proof = currentPassword
        ? { currentPassword }
        : ssoReauthGrantId
          ? { ssoReauthGrantId }
          : {};
      const generation = useAuthStore.getState().sessionGeneration;
      let stepUpGrantId: string | undefined;
      let grantMintedAt = 0;
      if (addingBackup) {
        // Minted at Verify, not before setup: grants live 300 s and scanning a
        // QR code can take longer. A grant a previous attempt left unspent (a
        // mistyped code) is presented again rather than prompting twice.
        const held = reusableGrant(totpBackupGrant, generation);
        stepUpGrantId = held?.grantId;
        grantMintedAt = held?.mintedAt ?? 0;
        if (!stepUpGrantId) {
          try {
            grantMintedAt = Date.now();
            stepUpGrantId = await mintStepUpGrant({ operation: 'add_factor', reauth: { method: 'passkey' } });
          } catch (err) {
            // Nothing reached /mfa/enable, so the typed code is unspent.
            setMfaError(mapFactorStepUpError(err, 'passkey'));
            return 'not-sent';
          }
        }
      }
      // runaction-exempt: inline-feedback handler. Failures land in `mfaError`; the caller
      // (MFASettings) also keys off the returned boolean, so a toast would double
      // up on the banner the enrollment step already shows.
      const response = await fetchWithAuth('/auth/mfa/enable', {
        method: 'POST',
        // #4470 landed the durable API-side fix the #4413 stopgap was waiting
        // for: a rejected TOTP or step-up proof is now 400 + a stable `code`,
        // so it never reaches fetchWithAuth's 401 refresh-and-evict path and
        // the opt-out flag is no longer needed. A 401 from here now means only
        // "your bearer expired", which SHOULD refresh.
        body: JSON.stringify({ code, ...proof, ...(stepUpGrantId ? { stepUpGrantId } : {}) })
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        if (stepUpGrantId) {
          // The server validates the grant before the code and spends it only
          // after the code verifies, so a rejected code leaves it usable.
          setTotpBackupGrant(grantStillUsable(response.status, errorData)
            ? { grantId: stepUpGrantId, sessionGeneration: generation, mintedAt: grantMintedAt }
            : null);
        }
        if (errorData.code === 'factor_state_changed') {
          // The account changed shape under the staged setup (another tab, an
          // admin reset): this QR can never be confirmed. Back to the status
          // card, where the row now reflects whatever the user does next.
          setMfaError(errorData.error ?? errorData.message ?? t('profilePage.failedToEnableMFA'));
          setQrCodeDataUrl(undefined);
          setTotpSecret(undefined);
          setSsoSetupReady(false);
          return 'restart';
        }
        if (errorData.code === ENROLLMENT_GRANT_EXPIRED_CODE) {
          // See requestMfaSetup — same dead-grant handling on the terminal write.
          dropSsoReauthGrant();
          throw new Error(t('profilePage.ssoReauthProofExpired'));
        }
        if (errorData.error === 'existing_factor_step_up_required') {
          // The grant expired or a factor changed since it was minted; the
          // next Verify asks for the passkey again.
          throw new Error(t('profilePage.passkeyStepUpVerificationExpired'));
        }
        throw new Error(
          errorData.error ?? errorData.message ?? t('profilePage.failedToEnableMfaHttp', { status: response.status })
        );
      }

      const data = await response.json();
      if (data.backup === true) {
        setTotpBackupGrant(null);
        // The primary is unchanged, so only the session moves: the write
        // bumped mfa_epoch and revoked every refresh family (SR2-07), and
        // `tokens` is this tab's replacement. commitMfaEnrollmentIfCurrent
        // would wrongly flip the primary to TOTP.
        const tokens = data.tokens?.accessToken ? data.tokens as Tokens : undefined;
        const store = useAuthStore.getState();
        const adopted = tokens ? store.commitReissuedSessionIfCurrent(generation, tokens) : false;
        const sessionStillCurrent = useAuthStore.getState().sessionGeneration === generation;
        if (sessionStillCurrent) useAuthStore.getState().updateUser({ totpEnrolled: true });
        setUser(prev => (prev ? { ...prev, totpEnrolled: true } : null));
        setMfaSuccess(withReauthNotice(t('profilePage.authenticatorBackupAdded'), sessionStillCurrent && !adopted));
        setQrCodeDataUrl(undefined);
        setTotpSecret(undefined);
        dropSsoReauthGrant();
        setSsoSetupReady(false);
        return 'backup-added';
      }
      const enrollmentStateCommitted = useAuthStore.getState().commitMfaEnrollmentIfCurrent(
        generation,
        'totp',
        data.tokens?.accessToken ? data.tokens : undefined,
      );
      const enrollmentReplacementAdopted = Boolean(data.tokens?.accessToken) && enrollmentStateCommitted;
      setUser(prev => (prev ? { ...prev, mfaEnabled: true, mfaMethod: 'totp', totpEnrolled: true } : null));
      setRecoveryCodes(data.recoveryCodes);
      setMfaSuccess(withReauthNotice(t('profilePage.multiFactorAuthenticationEnabledSuccessfully'), enrollmentReplacementAdopted));
      setQrCodeDataUrl(undefined);
      // /mfa/enable is the terminal write that BURNS the grant. Drop it so a
      // later action on this page can't retry with a proof the server has
      // already spent.
      dropSsoReauthGrant();
      setSsoSetupReady(false);
      return true;
    } catch (error) {
      setMfaError(error instanceof Error ? error.message : t('profilePage.failedToEnableMFA'));
      return false;
    } finally {
      setMfaLoading(false);
    }
  };

  /**
   * #5038: these factor writes revoke every refresh family and hand the caller a
   * REPLACEMENT session in the same response. The API withholds `tokens` only
   * when its own post-commit install failed — the families are already gone, so
   * THIS tab's session is dead even though the write succeeded. Say so with the
   * success message rather than letting the user discover it as a disconnected
   * /login?reason=session-expired on some later screen.
   *
   * A response from an older generation needs no notice because the newer
   * session owns its own authentication state.
   */
  const withReauthNotice = (message: string, requiresReauth: boolean) =>
    (requiresReauth ? `${message}. ${t('profilePage.signInAgainToContinue')}` : message);

  /**
   * #4045: the "user at the keyboard" proof a factor-MANAGEMENT request sends —
   * the password a password account typed, or the SSO re-auth grant a
   * passwordless account brought back from its IdP. Exactly one, never both.
   */
  const manageProof = (currentPassword: string): { currentPassword: string } | { ssoReauthGrantId: string } | Record<string, never> => {
    if (currentPassword) return { currentPassword };
    if (isPasswordless && ssoReauthGrantId) return { ssoReauthGrantId };
    return {};
  };

  /**
   * #4045: the API rejected (or never had) the SSO grant for a management
   * action. Drop it — that is what swaps the submit back to the "Verify with
   * your identity provider" button — and say so in the user's language rather
   * than rendering the server's English. Returns the message to throw, or null
   * when the rejection is not about the grant.
   */
  const deadManageGrantMessage = (errorData: { code?: unknown }): string | null => {
    if (typeof errorData.code !== 'string' || !SSO_REAUTH_MANAGE_DEAD_GRANT_CODES.has(errorData.code)) return null;
    dropSsoReauthGrant();
    return t('profilePage.ssoReauthManageProofExpired');
  };

  /** A passwordless account's grant is single-use: once spent, forget it. */
  const forgetSpentManageGrant = (currentPassword: string) => {
    if (!currentPassword && isPasswordless) dropSsoReauthGrant();
  };

  const handleMfaDisable = async (code: string, currentPassword: string): Promise<boolean> => {
    setMfaError(undefined);
    setMfaSuccess(undefined);
    // Captured before the request so a logout that races it is detectable.
    const generation = useAuthStore.getState().sessionGeneration;
    try {
      setMfaLoading(true);
      // runaction-exempt: inline-feedback handler. Failures land in `mfaError`. Success is NOT a
      // plain toast either: it may carry a re-issued session, so the message is
      // composed by withReauthNotice above.
      const response = await fetchWithAuth('/auth/mfa/disable', {
        method: 'POST',
        body: JSON.stringify({ code, ...manageProof(currentPassword) })
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(
          deadManageGrantMessage(errorData)
            ?? errorData.error ?? errorData.message ?? t('profilePage.failedToDisableMfaHttp', { status: response.status })
        );
      }
      forgetSpentManageGrant(currentPassword);

      const data = await response.json();
      // #4934: disabling MFA rotates the SESSION too — the API advances mfa_epoch
      // and revokes every refresh family so no OTHER session survives the factor
      // removal, and hands this caller a replacement in the same response. Adopt
      // it before rendering success (the refresh/CSRF cookies came with it);
      // keeping the pre-disable token means the next request 401s, its refresh
      // fails against a revoked family, and the user is bounced to
      // /login?reason=session-expired by the very action they just took.
      // A refused commit (a logout raced the request) is not an error: MFA is
      // already off, so the success message still has to be shown.
      const disableStateCommitted = useAuthStore.getState().commitMfaDisableIfCurrent(
        generation,
        data.tokens?.accessToken ? data.tokens : undefined,
      );
      const disableReplacementAdopted = Boolean(data.tokens?.accessToken) && disableStateCommitted;
      setUser(prev => (prev ? { ...prev, mfaEnabled: false, mfaMethod: null, totpEnrolled: false } : null));
      setRecoveryCodes(undefined);
      setMfaSuccess(withReauthNotice(t('profilePage.multiFactorAuthenticationDisabled'), disableReplacementAdopted));
      return true;
    } catch (error) {
      setMfaError(error instanceof Error ? error.message : t('profilePage.failedToDisableMFA'));
      return false;
    } finally {
      setMfaLoading(false);
    }
  };

  /**
   * #4414: this endpoint REGENERATES — it invalidates every code the user
   * already holds. MFASettings gates it behind an explicit confirm and only
   * reveals codes when this resolves `true`, so a failed call can never
   * re-display the previous set as though it were the new one.
   */
  const handleSendRecoveryStepUpCode = async (): Promise<boolean> => {
    if (passkeyDialog?.kind === 'delete') {
      setPasskeyError(undefined);
      setPasskeySuccess(undefined);
    } else {
      setMfaError(undefined);
      setMfaSuccess(undefined);
    }
    try {
      // runaction-exempt: inline-feedback handler. Failures land in `mfaError` and the boolean
      // return withholds the code entry step.
      const response = await fetchWithAuth('/auth/mfa/step-up/sms/send', { method: 'POST' });
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error ?? errorData.message ?? t('profilePage.failedToSendVerificationCode', {
          defaultValue: 'Failed to send verification code',
        }));
      }
      if (passkeyDialog?.kind === 'delete') setPasskeySuccess(t('profilePage.verificationCodeSent', { defaultValue: 'Verification code sent' }));
      else setMfaSuccess(t('profilePage.verificationCodeSent', { defaultValue: 'Verification code sent' }));
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : t('profilePage.failedToSendVerificationCode', { defaultValue: 'Failed to send verification code' });
      if (passkeyDialog?.kind === 'delete') setPasskeyError(message);
      else setMfaError(message);
      return false;
    }
  };

  /**
   * #10650: remove the authenticator app WITHOUT switching MFA off — the
   * backup beside a passkey primary, or a TOTP primary whose passkey the
   * server then promotes. Two proofs, as for every factor-management write:
   * the user at the keyboard (`manageProof`) and a `remove_totp` grant from a
   * passkey or the authenticator itself.
   */
  const handleRemoveTotp = async (currentPassword: string, factor: TotpRemovalProof): Promise<boolean> => {
    setMfaError(undefined);
    setMfaSuccess(undefined);
    // Captured before the requests so a logout that races them is detectable.
    const generation = useAuthStore.getState().sessionGeneration;
    try {
      setMfaLoading(true);
      const held = reusableGrant(totpRemoveGrant, generation);
      let stepUpGrantId = held?.grantId;
      let grantMintedAt = held?.mintedAt ?? 0;
      if (!stepUpGrantId) {
        try {
          grantMintedAt = Date.now();
          stepUpGrantId = await mintStepUpGrant({
            operation: 'remove_totp',
            reauth: factor.method === 'totp' ? { method: 'totp', code: factor.code } : { method: 'passkey' },
          });
        } catch (err) {
          setMfaError(mapFactorStepUpError(err, factor.method));
          return false;
        }
      }
      // runaction-exempt: inline-feedback handler. Failures land in `mfaError` (the remove view
      // stays open on the returned `false`); success may carry a replacement
      // session, so the message is composed by withReauthNotice.
      const response = await fetchWithAuth('/auth/mfa/totp/remove', {
        method: 'POST',
        body: JSON.stringify({ ...manageProof(currentPassword), stepUpGrantId }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        // Refusals raised before the grant is spent (a mistyped password, a
        // state the pre-check refused) leave it usable for the retry.
        setTotpRemoveGrant(grantStillUsable(response.status, data)
          ? { grantId: stepUpGrantId, sessionGeneration: generation, mintedAt: grantMintedAt }
          : null);
        if (data.code === 'totp_not_enrolled') {
          // The authenticator is already gone (removed from another tab or by
          // an admin reset): stop showing a Remove that cannot succeed.
          if (useAuthStore.getState().sessionGeneration === generation) {
            useAuthStore.getState().updateUser({ totpEnrolled: false });
          }
          setUser(prev => (prev ? { ...prev, totpEnrolled: false } : null));
        }
        throw new Error(
          deadManageGrantMessage(data)
            ?? (data.error === 'existing_factor_step_up_required' ? t('profilePage.passkeyStepUpVerificationExpired') : null)
            ?? data.error ?? data.message ?? t('profilePage.failedToRemoveAuthenticatorApp')
        );
      }
      setTotpRemoveGrant(null);
      forgetSpentManageGrant(currentPassword);

      // Same session contract as passkey add/delete (#5038): every other
      // session was revoked and `tokens` is this tab's replacement.
      // The response names the surviving primary; MFA stays on by construction.
      const removal: { mfaEnabled: true; mfaMethod: unknown; tokens?: Tokens } = {
        mfaEnabled: true,
        mfaMethod: data.mfaMethod,
        tokens: data.tokens?.accessToken ? data.tokens : undefined,
      };
      const { adopted: mfaStateCommitted, mfaState } = adoptPasskeyMutationSession(generation, removal);
      if (mfaStateCommitted) useAuthStore.getState().updateUser({ totpEnrolled: false });
      const sessionStillCurrent = useAuthStore.getState().sessionGeneration === generation;
      const removeRequiresReauth = sessionStillCurrent && !(data.tokens?.accessToken && mfaStateCommitted);
      setUser(prev => (prev ? { ...prev, ...(mfaState ?? {}), totpEnrolled: false } : null));
      setMfaSuccess(withReauthNotice(t('profilePage.authenticatorAppRemoved'), removeRequiresReauth));
      return true;
    } catch (error) {
      setMfaError(error instanceof Error ? error.message : t('profilePage.failedToRemoveAuthenticatorApp'));
      return false;
    } finally {
      setMfaLoading(false);
    }
  };

  const handleGenerateRecoveryCodes = async (
    currentPassword: string,
    currentFactorCode: string,
    proofMethod?: 'totp',
  ): Promise<boolean> => {
    setMfaError(undefined);
    setMfaSuccess(undefined);
    // Captured before the request so a logout that races it is detectable.
    const generation = useAuthStore.getState().sessionGeneration;
    try {
      setMfaLoading(true);
      // #10650: a passkey primary may prove the rotation with its
      // authenticator backup — the passkey may be the very thing it lost.
      const method = proofMethod === 'totp' && user?.totpEnrolled === true
        ? 'totp'
        : user?.mfaMethod ?? 'totp';
      let stepUpBody: Record<string, unknown>;
      if (method === 'passkey') {
        // runaction-exempt: inline-feedback handler, step 1 of 3 (options -> step-up -> rotate).
        // A failure of ANY step throws into the single catch that sets `mfaError`;
        // per-step toasts would report the same rotation failing three times.
        const optionsResponse = await fetchWithAuth('/auth/mfa/step-up/options', { method: 'POST' });
        if (!optionsResponse.ok) {
          const errorData = await optionsResponse.json().catch(() => ({}));
          throw new Error(errorData.error ?? errorData.message ?? t('profilePage.failedToVerifyCurrentFactor', {
            defaultValue: 'Failed to verify current MFA factor',
          }));
        }
        const optionsData = await optionsResponse.json();
        const optionsJSON = (optionsData.options ?? optionsData.optionsJSON ?? optionsData) as PasskeyAuthenticationOptions;
        const credential = await getPasskeyCredential(optionsJSON);
        stepUpBody = { method: 'passkey', credential, operation: 'rotate_recovery_codes' };
      } else if (method === 'totp' || method === 'sms') {
        stepUpBody = { method, code: currentFactorCode, operation: 'rotate_recovery_codes' };
      } else {
        throw new Error(t('profilePage.failedToVerifyCurrentFactor', {
          defaultValue: 'Failed to verify current MFA factor',
        }));
      }

      // runaction-exempt: inline-feedback handler, step 2 of 3 — see the options call above.
      const stepUpResponse = await fetchWithAuth('/auth/mfa/step-up', {
        method: 'POST',
        body: JSON.stringify(stepUpBody),
      });
      if (!stepUpResponse.ok) {
        const errorData = await stepUpResponse.json().catch(() => ({}));
        throw new Error(totpCodeRejectedMessage(stepUpBody, errorData)
          ?? errorData.error ?? errorData.message ?? t('profilePage.failedToVerifyCurrentFactor', {
            defaultValue: 'Failed to verify current MFA factor',
          }));
      }
      const stepUpData = await stepUpResponse.json();
      if (typeof stepUpData.stepUpGrantId !== 'string' || !stepUpData.stepUpGrantId) {
        throw new Error(t('profilePage.failedToVerifyCurrentFactor', {
          defaultValue: 'Failed to verify current MFA factor',
        }));
      }

      // runaction-exempt: inline-feedback handler, step 3 of 3 — see the options call above. The
      // boolean return is what gates revealing the new codes, so a failure here
      // can never re-display the previous set as though it were the new one.
      const response = await fetchWithAuth('/auth/mfa/recovery-codes', {
        method: 'POST',
        body: JSON.stringify({ ...manageProof(currentPassword), stepUpGrantId: stepUpData.stepUpGrantId })
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(
          deadManageGrantMessage(errorData)
            ?? errorData.error ?? errorData.message ?? t('profilePage.failedToGenerateRecoveryCodes')
        );
      }
      forgetSpentManageGrant(currentPassword);

      const data = await response.json();
      // #4480: rotating the codes rotates the SESSION too — the API advances
      // mfa_epoch and revokes every refresh family, so the token this page is
      // holding is already dead and the only live one is in this response.
      // Adopt it before revealing the codes; the refresh/CSRF cookies came with
      // the same response. Refusal (stale generation) is not an error: the codes
      // are already minted and the old set is already gone, so they still have
      // to be shown — the user would otherwise be left with no working set at all.
      if (data.tokens?.accessToken) {
        useAuthStore.getState().commitReissuedSessionIfCurrent(generation, data.tokens);
      }
      setRecoveryCodes(data.recoveryCodes);
      setMfaSuccess(t('profilePage.newRecoveryCodesGenerated'));
      return true;
    } catch (error) {
      setMfaError(error instanceof Error ? error.message : t('profilePage.failedToGenerateRecoveryCodes'));
      return false;
    } finally {
      setMfaLoading(false);
    }
  };

  /**
   * SR2-20 mint failure → human copy. `mintStepUpGrant`'s own message is the
   * server's literal English `error` string (never localized), so a rejected
   * proof must be branched on `responseCode`/`status` the same way
   * ApproverDevicesSection's `mapRegisterError` does — never rendered as-is.
   */
  const mapPasskeyStepUpMintError = (err: unknown, method: ReauthTier): string => {
    if (err instanceof Error && (err.name === 'NotAllowedError' || err.name === 'AbortError')) {
      return t('profilePage.passkeySetupWasCanceledOrTimedOut');
    }
    if (err instanceof StepUpMintError) {
      if (err.responseCode === 'mfa_proof_invalid' || err.status === 400) {
        // #10650: a TOTP code is single-use per time step, so the one that
        // just signed the user in is refused here — say what to do.
        return method === 'totp'
          ? t('profilePage.authenticatorCodeRejectedWaitForNext')
          : t('profilePage.passkeyStepUpIncorrectCode');
      }
      if (err.status === 429) {
        return t('profilePage.passkeyStepUpTooManyAttempts');
      }
      return t('profilePage.passkeyStepUpVerificationExpired');
    }
    return err instanceof Error ? err.message : t('profilePage.failedToAddPasskey');
  };

  /**
   * #10650: the same mapping for the authenticator-app flows (backup add,
   * removal), whose cancelled passkey prompt is a confirmation, not a setup.
   */
  const mapFactorStepUpError = (err: unknown, method: 'passkey' | 'totp'): string => {
    if (err instanceof Error && (err.name === 'NotAllowedError' || err.name === 'AbortError')) {
      return t('profilePage.passkeyConfirmationCanceled');
    }
    // A refused assertion is not a mistyped code: nothing was typed.
    if (method === 'passkey' && err instanceof StepUpMintError
      && (err.responseCode === 'mfa_proof_invalid' || err.status === 400)) {
      return t('profilePage.passkeyProofRejected');
    }
    if (err instanceof StepUpMintError) return mapPasskeyStepUpMintError(err, method);
    return err instanceof Error ? err.message : t('profilePage.failedToVerifyCurrentFactor');
  };

  /**
   * #10650: a refused TOTP proof on the hand-rolled `/auth/mfa/step-up` calls
   * (delete passkey, rotate recovery codes). Null when the proof was not a
   * TOTP code or the refusal is about something else.
   */
  const totpCodeRejectedMessage = (stepUpBody: Record<string, unknown>, errorData: { code?: unknown }): string | null =>
    stepUpBody.method === 'totp' && errorData.code === 'mfa_proof_invalid'
      ? t('profilePage.authenticatorCodeRejectedWaitForNext')
      : null;

  /**
   * Sweep paper cut #3: a passkey registration 500 (e.g. a WebAuthn origin
   * mismatch that isn't a `PasskeyChallengeError` on the API side) falls
   * through to the API's generic `app.onError` handler, whose JSON body is
   * always `{ error: 'Internal Server Error' }` in production — that literal
   * string used to be echoed verbatim as `passkeyError`. A 4xx from this pair
   * of routes DOES carry a meaningful `error`/`message` (bad password, expired
   * challenge, etc.) and should still be shown; a 5xx never does, so show a
   * translated "try again" message instead of the raw status text.
   */
  const resolvePasskeyRegistrationError = (
    data: { error?: unknown; message?: unknown },
    status: number,
    fallbackKey: string
  ): string => {
    if (status >= 500) {
      return t('profilePage.passkeyRegistrationServerError');
    }
    return (
      (typeof data.error === 'string' && data.error) ||
      (typeof data.message === 'string' && data.message) ||
      t(/* i18n-dynamic */ fallbackKey, { status })
    );
  };

  const handleAddPasskey = async () => {
    if (isAddingPasskey) return;
    // #4018: a passwordless SSO account proves identity with a fresh forced IdP
    // round-trip instead of a password it does not have. Without this the
    // handler hard-returned on `!passkeyPassword` and a passwordless user could
    // never register a passkey at all — the exact dead end this feature exists
    // to remove, with the API side already accepting the grant and no caller.
    if (isPasswordless) {
      if (!ssoReauthGrantId) {
        // Belt-and-braces: the card renders the re-verify CTA instead of a
        // submit in this state, so this is only reachable programmatically.
        setPasskeyError(t('profilePage.passkeyIdpVerificationRequired'));
        return;
      }
    } else if (!passkeyPassword) {
      return;
    }
    // SR2-20: the step-up step is showing (a prior submit 403'd). No usable
    // factor (SMS-only accounts — /auth/mfa/step-up has no authenticated SMS
    // sender wired up here, same gap as MaintenanceModeDialog's) can never
    // resolve; a TOTP tier needs its 6-digit code before minting is worth a
    // round trip.
    if (passkeyStepUpNeeded) {
      if (passkeyStepUpTier === 'password') return;
      if (passkeyStepUpTier === 'totp' && passkeyStepUpCode.length !== 6) return;
    }
    setPasskeyError(undefined);
    setPasskeySuccess(undefined);
    try {
      setIsAddingPasskey(true);
      const label = passkeyName.trim() || 'Passkey';

      // SR2-20: mint the existing-factor step-up grant BEFORE the registration
      // round-trip, exactly once per submit. A fresh grant is minted only when
      // the step-up step is showing — the initial submit never carries one, so
      // an account with no existing factor (first-time enrollment) never pays
      // for a step-up it does not need.
      let stepUpGrantId: string | undefined;
      if (passkeyStepUpNeeded) {
        try {
          stepUpGrantId = await mintStepUpGrant({
            operation: 'add_factor',
            reauth:
              passkeyStepUpTier === 'passkey'
                ? { method: 'passkey' }
                : { method: 'totp', code: passkeyStepUpCode },
          });
        } catch (err) {
          setPasskeyStepUpCode('');
          setPasskeyError(mapPasskeyStepUpMintError(err, passkeyStepUpTier));
          return;
        }
      }

      // The SAME grant id goes to BOTH calls: register/options only VALIDATES
      // it, register/verify CONSUMES it. Minting a second grant in between
      // would fail the consume — each is bound to the epochs + sid captured at
      // mint time — and burn the user's round trip for nothing.
      //
      // The password road is deliberately asymmetric: it proves itself ONCE at
      // register/options. registerVerifySchema carries no password field at all
      // (the server calls resolveEnrollmentStepUp there with
      // `passwordAlreadyProven`), so re-sending the plaintext password would be
      // a second exposure buying nothing.
      // Captured before the requests so a logout that races them is detectable
      // when the replacement session comes back (#5038).
      const generation = useAuthStore.getState().sessionGeneration;
      const optionsProof = isPasswordless
        ? { ssoReauthGrantId }
        : { currentPassword: passkeyPassword };
      const verifyProof = isPasswordless ? { ssoReauthGrantId } : {};
      // #4470: `/auth/passkeys/register/{options,verify}` and the delete below
      // answer a rejected step-up password (or a stale registration challenge)
      // with 400 + a stable `code`, so these calls need no 401 opt-out — a 401
      // from them now means only that the bearer expired, which SHOULD refresh.
      // runaction-exempt: inline-feedback handler, step 1 of 2 (options -> verify). Failures land
      // in `passkeyError`, and the `existing_factor_step_up_required` branch below
      // is a UI state transition rather than an error at all — runAction would
      // toast it as a failure.
      const optionsResponse = await fetchWithAuth('/auth/passkeys/register/options', {
        method: 'POST',
        body: JSON.stringify({
          ...optionsProof,
          name: label,
          ...(stepUpGrantId ? { stepUpGrantId } : {}),
        })
      });

      const optionsData = await optionsResponse.json().catch(() => ({}));
      if (!optionsResponse.ok) {
        // SR2-20: the account already holds an MFA factor and this submit
        // carried no grant yet — reveal the step-up step instead of the raw
        // enum (paper cut G4-7). A SECOND rejection (a grant WAS sent and
        // still bounced — a factor changed mid-flight and bumped mfa_epoch)
        // is not silently retried into a loop: reset to the pre-step-up state
        // with a translated message instead.
        if (optionsData.error === 'existing_factor_step_up_required') {
          setPasskeyStepUpCode('');
          if (!stepUpGrantId) {
            setPasskeyStepUpNeeded(true);
            return;
          }
          setPasskeyStepUpNeeded(false);
          setPasskeyError(t('profilePage.passkeyStepUpVerificationExpired'));
          return;
        }
        if (optionsData.code === ENROLLMENT_GRANT_EXPIRED_CODE) {
          // The passkey road calls the SAME resolveEnrollmentStepUp as the TOTP
          // road above, so it can receive this code too — see requestMfaSetup.
          dropSsoReauthGrant();
          throw new Error(t('profilePage.ssoReauthProofExpired'));
        }
        throw new Error(
          resolvePasskeyRegistrationError(optionsData, optionsResponse.status, 'profilePage.failedToStartPasskeyHttp')
        );
      }

      const optionsJSON = (optionsData.options ?? optionsData.optionsJSON) as PasskeyRegistrationOptions;
      const credential = await createPasskeyCredential(optionsJSON);
      // runaction-exempt: inline-feedback handler, step 2 of 2 — see the options call above.
      const verifyResponse = await fetchWithAuth('/auth/passkeys/register/verify', {
        method: 'POST',
        body: JSON.stringify({
          name: label,
          credential,
          ...verifyProof,
          ...(stepUpGrantId ? { stepUpGrantId } : {}),
        })
      });

      const verifyData = await verifyResponse.json().catch(() => ({}));
      if (!verifyResponse.ok) {
        if (verifyData.code === ENROLLMENT_GRANT_EXPIRED_CODE) {
          // See requestMfaSetup — same dead-grant handling on the terminal write.
          dropSsoReauthGrant();
          throw new Error(t('profilePage.ssoReauthProofExpired'));
        }
        throw new Error(
          resolvePasskeyRegistrationError(verifyData, verifyResponse.status, 'profilePage.failedToSavePasskeyHttp')
        );
      }

      // #5038: registering a passkey rotates the SESSION too — the API advances
      // mfa_epoch and revokes every refresh family so no OTHER session survives
      // the account's factor set changing, and hands this caller a replacement
      // in the same response. Adopt it (the refresh/CSRF cookies came with it);
      // keeping the pre-registration token means the next request 401s on the
      // stale `mep`, its refresh fails against a revoked family, and the user is
      // bounced to /login?reason=session-expired by the very action they just
      // took. A refused commit (a logout raced the request) is not an error —
      // the passkey is already registered, so success still has to be shown.
      const { adopted: mfaStateCommitted, mfaState } = adoptPasskeyMutationSession(generation, verifyData);
      const sessionStillCurrent = useAuthStore.getState().sessionGeneration === generation;
      const registerRequiresReauth = sessionStillCurrent
        && !(verifyData.tokens?.accessToken && mfaStateCommitted);
      if (mfaStateCommitted && mfaState) {
        setUser(prev => (prev ? { ...prev, ...mfaState, totpEnrolled: totpEnrolledAfterPrimaryChange(mfaState, prev.totpEnrolled) } : null));
      }
      setPasskeyDialog(mfaStateCommitted && Array.isArray(verifyData.recoveryCodes) && verifyData.recoveryCodes.length ? { kind: 'recovery', codes: verifyData.recoveryCodes } : null);
      setPasskeyName('');
      setPasskeyPassword('');
      // register/verify is the terminal write that BURNS the grant. Drop it so
      // a later action on this page can't retry with a proof the server has
      // already spent — same rule as the TOTP terminal write.
      dropSsoReauthGrant();
      setSsoSetupReady(false);
      setPasskeyStepUpNeeded(false);
      setPasskeyStepUpCode('');
      setPasskeyStepUpUseTotp(false);
      setPasskeySuccess(withReauthNotice(t('profilePage.passkeyAdded'), registerRequiresReauth));
      if (mfaStateCommitted) await loadPasskeys();
    } catch (error) {
      if (error instanceof Error && error.name === 'NotAllowedError') {
        setPasskeyError(t('profilePage.passkeySetupWasCanceledOrTimedOut'));
      } else {
        setPasskeyError(error instanceof Error ? error.message : t('profilePage.failedToAddPasskey'));
      }
    } finally {
      setIsAddingPasskey(false);
    }
  };

  const handleRenamePasskey = async (passkeyId: string) => {
    const name = editingPasskeyName.trim();
    if (!name || mutatingPasskeyId) return;
    setPasskeyError(undefined);
    setPasskeySuccess(undefined);
    try {
      setMutatingPasskeyId(passkeyId);
      // runaction-exempt: inline-feedback handler. Failures land in `passkeyError`, rendered in
      // the passkey list above the row being renamed.
      const response = await fetchWithAuth(`/auth/passkeys/${encodeURIComponent(passkeyId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ name })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.error ?? data.message ?? t('profilePage.failedToRenamePasskeyHttp', { status: response.status }));
      }
      setPasskeys(prev => prev.map(passkey => (
        passkey.id === passkeyId ? { ...passkey, name: data.passkey?.name ?? name } : passkey
      )));
      setEditingPasskeyId(null);
      setEditingPasskeyName('');
      setPasskeySuccess(t('profilePage.passkeyRenamed'));
    } catch (error) {
      setPasskeyError(error instanceof Error ? error.message : t('profilePage.failedToRenamePasskey'));
    } finally {
      setMutatingPasskeyId(null);
    }
  };

  /** Why a delete cannot start yet (null = it can): no password, or (#4045) no SSO grant. */
  const deletePasskeyProofMissing = (): string | null => {
    if (isPasswordless) return ssoReauthGrantId ? null : t('profilePage.verifyWithIdpToDeletePasskey');
    return passkeyPassword ? null : t('profilePage.currentPasswordIsRequiredToDeleteAPasskey');
  };

  const handleDeletePasskey = async (passkeyId: string) => {
    if (mutatingPasskeyId) return;
    setPasskeyError(undefined);
    setPasskeySuccess(undefined);
    // #4045: a passwordless account has no password field to fill (it is
    // hidden) — its proof is the SSO re-auth grant. Asking it for a password
    // was a dead end; point it at the one action that can unblock it.
    const deleteProofMissing = deletePasskeyProofMissing();
    if (deleteProofMissing) {
      setPasskeyError(deleteProofMissing);
      return;
    }
    const method = deletePasskeyMethod;
    const factorCode = passkeyFactorCode.trim();
    const recoveryCode = isMfaRecoveryCode(factorCode);
    // Captured before the request so a logout that races it is detectable.
    const generation = useAuthStore.getState().sessionGeneration;
    const retryGrant = passkeyDeleteRetryGrant?.passkeyId === passkeyId
      && passkeyDeleteRetryGrant.sessionGeneration === generation
      ? passkeyDeleteRetryGrant
      : null;
    if ((method === 'totp' || method === 'sms' || deletePasskeyUsesTotp) && !factorCode && !retryGrant) {
      setPasskeyError(t('mFASettings.currentMfaCodeRequired', {
        defaultValue: 'Enter a current MFA code before deleting a passkey',
      }));
      return;
    }
    let stepUpGrantId: string | undefined;
    let deleteRequestPending = false;
    try {
      setMutatingPasskeyId(passkeyId);
      stepUpGrantId = retryGrant?.grantId;
      if (!retryGrant) {
        setPasskeyDeleteRetryGrant(null);
        let stepUpBody: Record<string, unknown>;
        if (method === 'passkey') {
          if (deletePasskeyUsesTotp) {
            // #10650: the authenticator backup proves the account when the
            // passkey being deleted is the one the user lost.
            stepUpBody = { method: 'totp', code: factorCode, operation: 'delete_passkey', passkeyId };
          } else if (recoveryCode) {
            stepUpBody = { method: 'recovery', code: factorCode, operation: 'delete_passkey', passkeyId };
          } else {
            // runaction-exempt: inline-feedback handler, step 1 of 3 (options -> step-up -> delete).
            const optionsResponse = await fetchWithAuth('/auth/mfa/step-up/options', { method: 'POST' });
            const optionsData = await optionsResponse.json().catch(() => ({}));
            if (!optionsResponse.ok) {
              throw new Error(optionsData.error ?? optionsData.message ?? t('profilePage.failedToVerifyCurrentFactor', {
                defaultValue: 'Failed to verify current MFA factor',
              }));
            }
            const optionsJSON = (optionsData.options ?? optionsData.optionsJSON ?? optionsData) as PasskeyAuthenticationOptions;
            const credential = await getPasskeyCredential(optionsJSON);
            stepUpBody = { method: 'passkey', credential, operation: 'delete_passkey', passkeyId };
          }
        } else if (method === 'totp' || method === 'sms') {
          stepUpBody = recoveryCode
            ? { method: 'recovery', code: factorCode, operation: 'delete_passkey', passkeyId }
            : { method, code: factorCode, operation: 'delete_passkey', passkeyId };
        } else {
          throw new Error(t('profilePage.failedToVerifyCurrentFactor', {
            defaultValue: 'Failed to verify current MFA factor',
          }));
        }

        // runaction-exempt: inline-feedback handler, step 2 of 3 — see the options call above.
        const stepUpResponse = await fetchWithAuth('/auth/mfa/step-up', {
          method: 'POST',
          body: JSON.stringify(stepUpBody),
        });
        const stepUpData = await stepUpResponse.json().catch(() => ({}));
        if (!stepUpResponse.ok || typeof stepUpData.stepUpGrantId !== 'string' || !stepUpData.stepUpGrantId) {
          throw new Error(totpCodeRejectedMessage(stepUpBody, stepUpData)
            ?? stepUpData.error ?? stepUpData.message ?? t('profilePage.failedToVerifyCurrentFactor', {
              defaultValue: 'Failed to verify current MFA factor',
            }));
        }
        stepUpGrantId = stepUpData.stepUpGrantId;
      }
      if (!stepUpGrantId) {
        throw new Error(t('profilePage.failedToVerifyCurrentFactor', {
          defaultValue: 'Failed to verify current MFA factor',
        }));
      }

      deleteRequestPending = true;
      // runaction-exempt: inline-feedback handler, step 3 of 3 — see the options call above.
      const response = await fetchWithAuth(`/auth/passkeys/${encodeURIComponent(passkeyId)}`, {
        method: 'DELETE',
        body: JSON.stringify({ ...manageProof(passkeyPassword), stepUpGrantId })
      });
      deleteRequestPending = false;
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const grantWasNotConsumed = data.stepUpGrantConsumed !== true;
        const retryableFailure = (data.code === 'invalid_credentials' && grantWasNotConsumed)
          || (data.code === 'last_mfa_factor_required' && grantWasNotConsumed)
          || (response.status === 409 && grantWasNotConsumed);
        setPasskeyDeleteRetryGrant(retryableFailure && stepUpGrantId
          ? { passkeyId, grantId: stepUpGrantId, sessionGeneration: generation }
          : null);
        throw new Error(
          deadManageGrantMessage(data)
            ?? data.error ?? data.message ?? t('profilePage.failedToDeletePasskeyHttp', { status: response.status })
        );
      }
      setPasskeyDeleteRetryGrant(null);
      forgetSpentManageGrant(passkeyPassword);
      // #5038: same contract as registration above — deleting a factor rotates
      // the caller's session rather than evicting it.
      const { adopted: mfaStateCommitted, mfaState } = adoptPasskeyMutationSession(generation, data);
      const sessionStillCurrent = useAuthStore.getState().sessionGeneration === generation;
      const deleteRequiresReauth = sessionStillCurrent
        && !(data.tokens?.accessToken && mfaStateCommitted);
      setPasskeyDialog(null);
      if (mfaStateCommitted) setPasskeys(prev => prev.filter(passkey => passkey.id !== passkeyId));
      setPasskeyPassword('');
      setPasskeyFactorCode('');
      if (mfaStateCommitted && mfaState) {
        setUser(prev => (prev ? { ...prev, ...mfaState, totpEnrolled: totpEnrolledAfterPrimaryChange(mfaState, prev.totpEnrolled) } : null));
      }
      setPasskeySuccess(withReauthNotice(t('profilePage.passkeyDeleted'), deleteRequiresReauth));
    } catch (error) {
      if (deleteRequestPending && stepUpGrantId) {
        setPasskeyDeleteRetryGrant({ passkeyId, grantId: stepUpGrantId, sessionGeneration: generation });
      }
      setPasskeyError(error instanceof Error ? error.message : t('profilePage.failedToDeletePasskey'));
    } finally {
      setMutatingPasskeyId(null);
    }
  };

  const passkeyStepUpFields = (
    <>
      {passkeyStepUpNeeded && (
        <div className="space-y-2 rounded-md border p-3" data-testid="passkey-stepup-section">
          <p className="text-sm font-medium">{t('profilePage.passkeyStepUpHeading')}</p>
          <p className="text-xs text-muted-foreground">
            {t('profilePage.passkeyStepUpIntro')}
          </p>
          {passkeyStepUpTier === 'passkey' ? (
            <p className="text-xs text-muted-foreground" data-testid="passkey-stepup-passkey-note">
              {t('stepUpPrompt.youWillConfirmWithYourPasskey')}
            </p>
          ) : passkeyStepUpTier === 'totp' ? (
            <>
              <label className="text-sm font-medium" htmlFor="passkey-stepup-code">
                {t('stepUpPrompt.authenticatorCode')}
              </label>
              <input
                id="passkey-stepup-code"
                data-testid="passkey-stepup-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={passkeyStepUpCode}
                onChange={event => setPasskeyStepUpCode(event.target.value.replace(/\D/g, ''))}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                disabled={isAddingPasskey}
              />
            </>
          ) : (
            <p className="text-xs text-muted-foreground" data-testid="passkey-stepup-no-factor">
              {t('profilePage.passkeyStepUpNoUsableFactor')}
            </p>
          )}
          {/* #10650: the user who lost their passkey and signed in with the
              authenticator proves the existing factor with a code instead. */}
          {passkeyStepUpAlternate === 'totp' && (
            <button
              type="button"
              data-testid={passkeyStepUpUseTotp ? 'passkey-stepup-use-passkey' : 'passkey-stepup-use-totp'}
              onClick={() => {
                setPasskeyStepUpUseTotp(!passkeyStepUpUseTotp);
                setPasskeyStepUpCode('');
                setPasskeyError(undefined);
              }}
              disabled={isAddingPasskey}
              className="block text-sm text-primary underline underline-offset-4 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {passkeyStepUpUseTotp ? t('stepUpPrompt.usePasskeyInstead') : t('stepUpPrompt.switchToAuthenticatorCode')}
            </button>
          )}
        </div>
      )}
    </>
  );

  const closePasskeyDialog = () => {
    if (isAddingPasskey || mutatingPasskeyId) return;
    setPasskeyDialog(null);
    setPasskeyName('');
    setPasskeyPassword('');
    setPasskeyFactorCode('');
    setPasskeyStepUpCode('');
    setPasskeyStepUpNeeded(false);
    setPasskeyStepUpUseTotp(false);
    setPasskeyDeleteUseTotp(false);
    setPasskeyError(undefined);
  };

  if (userLoadError && !user) {
    return (
      <div className="mx-auto max-w-2xl space-y-8">
        <h1 className="text-xl font-semibold tracking-tight">{t('profilePage.profileSettings')}</h1>
        <ErrorState
          title={t('profilePage.failedToLoadProfileData')}
          message={userLoadError.message}
          onRetry={userLoadError.retryable ? () => { void fetchUser(); } : undefined}
          busy={isLoadingUser}
          testId="profile-load-error"
        />
      </div>
    );
  }

  if (isLoadingUser || (sessionEnded && !user)) {
    return (
      <div className="flex u-min-h-px-400 items-center justify-center">
        <div className="text-sm text-muted-foreground">{t('profilePage.loadingProfile')}</div>
      </div>
    );
  }

  return (
    <UnsavedFormsContext.Provider value={registerForm}>
    <div className="mx-auto max-w-2xl space-y-8">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{t('profilePage.profileSettings')}</h1>
        <p className="text-sm text-muted-foreground">
          {t('profilePage.manageYourAccountSettingsAndSecurityPreferences')}</p>
      </div>

      {/* Profile Information */}
      <form
        onSubmit={handleSubmit(handleProfileSubmit)}
        className="space-y-6 rounded-lg border bg-card p-6 shadow-xs"
      >
        <div className="space-y-1">
          <h2 className="text-lg font-semibold">{t('profilePage.profileInformation')}</h2>
          <p className="text-sm text-muted-foreground">{t('profilePage.updateYourPersonalDetails')}</p>
        </div>

        <div className="space-y-3">
          <p className="text-sm font-medium">{t('profilePage.avatar')}</p>
          <div className="flex items-start gap-4">
            <div
              data-testid="avatar-dropzone"
              onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={handleAvatarDrop}
              className={`flex h-24 w-24 shrink-0 items-center justify-center overflow-hidden rounded-full border text-xl font-medium ${
                isDragging
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'border-transparent bg-muted text-muted-foreground'
              }`}
            >
              {previewAvatarUrl ? (
                <img
                  src={previewAvatarUrl}
                  alt={user?.name ?? t('profilePage.userAvatar')}
                  className="h-24 w-24 rounded-full object-cover"
                />
              ) : (
                user?.name?.charAt(0).toUpperCase() ?? '?'
              )}
            </div>
            <div className="flex-1 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  className="hidden"
                  onChange={handleAvatarFilePicked}
                  data-testid="avatar-file-input"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isProfileLoading}
                  className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted transition-colors disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {t('profilePage.changePicture')}</button>
                {canRemoveAvatar && (
                  <button
                    type="button"
                    onClick={handleAvatarRemove}
                    disabled={isProfileLoading}
                    className="rounded-md border px-3 py-1.5 text-sm font-medium text-destructive hover:bg-destructive/10 transition-colors disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {t('profilePage.remove')}
                  </button>
                )}
              </div>
              {avatarChange && (
                <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/30 px-3 py-2 text-sm">
                  <span className="truncate">
                    {avatarChange.kind === 'replace' ? avatarChange.file.name : t('profilePage.pictureRemovalPending')}
                  </span>
                  <div className="ml-auto flex gap-2">
                    <button
                      type="button"
                      onClick={handleAvatarUndo}
                      disabled={isProfileLoading}
                      className="rounded-md border px-3 py-1 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {t('profilePage.undoAvatarChange')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="space-y-2">
          <label htmlFor="name" className="text-sm font-medium">
            {t('profilePage.name')}</label>
          <input
            id="name"
            type="text"
            autoComplete="name"
            placeholder={t('profilePage.yourName')}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...register('name')}
          />
          {errors.name && <p className="text-sm text-destructive">{errors.name.message}</p>}
        </div>

        <div className="space-y-2">
          <label htmlFor="email" className="text-sm font-medium">
            {t('profilePage.email')}</label>
          <input
            id="email"
            type="email"
            value={user?.email ?? ''}
            disabled
            className="h-10 w-full rounded-md border bg-muted px-3 text-sm text-muted-foreground"
          />
          <p className="text-xs text-muted-foreground">
            {t('profilePage.emailCannotBeChangedContactSupportForAssistance')}</p>
        </div>

        {profileError && (
          <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {profileError}
          </div>
        )}

        {profileSuccess && (
          <div className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-600">
            {profileSuccess}
          </div>
        )}

        <button
          type="submit"
          disabled={isProfileLoading}
          className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isProfileLoading ? t('profilePage.saving') : t('profilePage.saveChanges')}
        </button>
      </form>

      {/* Change Password */}
      {isPasswordless ? (
        <section
          data-testid="change-password-unavailable"
          className="space-y-1 rounded-lg border bg-card p-6 shadow-xs"
        >
          <h2 className="text-lg font-semibold">{t('changePasswordForm.changePassword')}</h2>
          <p className="text-sm text-muted-foreground">{t('changePasswordForm.noPasswordNotice')}</p>
        </section>
      ) : (
        <ChangePasswordForm
          onSubmit={handlePasswordChange}
          errorMessage={passwordError}
          successMessage={passwordSuccess}
          loading={isChangingPassword}
        />
      )}

      {/* MFA Settings */}
      <MFASettings
        enabled={user?.mfaEnabled ?? false}
        mfaMethod={user?.mfaMethod}
        hasPassword={user?.hasPassword}
        onSsoReauth={() => handleSsoReauthStart('totp')}
        onSsoReauthManage={(intent) => handleSsoReauthStart(intent)}
        ssoSetupReady={ssoSetupReady}
        ssoResumeView={mfaResumeView}
        ssoReauthGrantAvailable={hasSsoReauthGrant}
        totpEnrolled={user?.totpEnrolled}
        totpAllowed={totpAllowed}
        smsDisallowed={smsAllowed === false}
        passkeyCount={passkeys.length}
        phoneLast4={user?.phoneLast4 ?? undefined}
        onRemoveTotp={handleRemoveTotp}
        qrCodeDataUrl={qrCodeDataUrl}
        totpSecret={totpSecret}
        recoveryCodes={recoveryCodes}
        onRequestSetup={handleMfaRequestSetup}
        onEnable={handleMfaEnable}
        onDisable={handleMfaDisable}
        onGenerateRecoveryCodes={handleGenerateRecoveryCodes}
        onSendRecoveryStepUpCode={handleSendRecoveryStepUpCode}
        errorMessage={mfaError}
        successMessage={mfaSuccess}
        loading={mfaLoading || isStartingSsoReauth}
      >
      {/* Passkeys */}
      <div
        ref={passkeyCardRef}
        data-testid="passkey-card"
        className="space-y-4 rounded-md border bg-muted/30 p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-sm font-medium">{t('profilePage.passkeys')}</h3>
        <div>
          {isPasswordless && !hasSsoReauthGrant ? (
            <button
              type="button"
              data-testid="passkey-sso-reauth"
              onClick={() => { void handleSsoReauthStart('passkey'); }}
              disabled={isAddingPasskey || isStartingSsoReauth}
              className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {t('profilePage.verifyWithYourIdentityProvider')}
            </button>
          ) : (
            <button
              type="button"
              data-testid="passkey-add"
              onClick={() => {
                setPasskeyPassword('');
                setPasskeyError(undefined);
                setPasskeySuccess(undefined);
                setPasskeyDialog({ kind: 'add' });
              }}
              disabled={
                isAddingPasskey
                || !!mutatingPasskeyId
              }
              className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground disabled:opacity-60"
            >
              {t('profilePage.addPasskey')}
            </button>
          )}
        </div>
        </div>

        <div className="space-y-3">
          {isLoadingPasskeys ? (
            <div className="rounded-md border bg-muted/30 p-4 text-sm text-muted-foreground">
              {t('profilePage.loadingPasskeys')}</div>
          ) : passkeys.length ? (
            passkeys.map(passkey => (
              <div key={passkey.id} className="rounded-md border bg-muted/30 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    {editingPasskeyId === passkey.id ? (
                      <input
                        type="text"
                        value={editingPasskeyName}
                        onChange={event => setEditingPasskeyName(event.target.value)}
                        className="h-9 w-full rounded-md border bg-background px-3 text-sm"
                        disabled={mutatingPasskeyId === passkey.id}
                        autoFocus
                      />
                    ) : (
                      <p className="truncate text-sm font-medium">{passkey.name || t('profilePage.passkey')}</p>
                    )}
                    <p className="text-xs text-muted-foreground">
                      {t('profilePage.lastUsedAt', { date: formatPasskeyDate(passkey.lastUsedAt) })}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    {editingPasskeyId === passkey.id ? (
                      <>
                        <button
                          type="button"
                          onClick={() => handleRenamePasskey(passkey.id)}
                          disabled={!editingPasskeyName.trim() || mutatingPasskeyId === passkey.id}
                          className="h-9 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          {mutatingPasskeyId === passkey.id ? t('profilePage.saving') : t('profilePage.save')}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingPasskeyId(null);
                            setEditingPasskeyName('');
                          }}
                          disabled={mutatingPasskeyId === passkey.id}
                          className="h-9 rounded-md border px-3 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          {t('profilePage.cancel')}</button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingPasskeyId(passkey.id);
                            setEditingPasskeyName(passkey.name || 'Passkey');
                            setPasskeyError(undefined);
                            setPasskeySuccess(undefined);
                          }}
                          disabled={!!mutatingPasskeyId}
                          className="h-9 rounded-md border px-3 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          {t('profilePage.rename')}</button>
                        <button
                          type="button"
                          data-testid="passkey-delete"
                          onClick={() => {
                            setPasskeyError(undefined);
                            setPasskeySuccess(undefined);
                            setPasskeyPassword('');
                            setPasskeyFactorCode('');
                            setUsePasskeyRecovery(false);
                            setPasskeyDeleteUseTotp(false);
                            setPasskeyDialog({ kind: 'delete', passkey });
                          }}
                          disabled={!!mutatingPasskeyId}
                          className="h-9 rounded-md border border-destructive/40 px-3 text-sm font-medium text-destructive transition hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          {mutatingPasskeyId === passkey.id ? t('profilePage.deleting') : t('profilePage.delete')}
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>
            ))
          ) : (
            <div className="rounded-md border bg-muted/30 p-4 text-sm text-muted-foreground">
              {t('profilePage.noPasskeysAreRegisteredForThisAccount')}</div>
          )}
        </div>



        {passkeySuccess && (
          <div className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-600">
            {passkeySuccess}
          </div>
        )}
        {passkeyError && !passkeyDialog && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {passkeyError}
          </div>
        )}
      </div>

      </MFASettings>

      {/* Connect SSO (self-service identity linking, #2183) */}
      <ConnectSsoCard />

      {/* Approval security (Breeze Authenticator) */}
      <ApproverDevicesSection
        passkeyCount={passkeys.length}
        mfaMethod={user?.mfaMethod ?? null}
        totpEnrolled={user?.totpEnrolled}
        hasPassword={user?.hasPassword}
        ssoReauthGrantId={ssoReauthGrantId}
        isStartingSsoReauth={isStartingSsoReauth}
        onStartSsoReauth={() => { void handleSsoReauthStart('approver_device'); }}
        onSsoReauthGrantSpent={dropSsoReauthGrant}
        landOnRegister={approverReauthReturn}
      />
      <ThemingSettings
        preferences={user?.preferences}
        onSaved={(preferences) => setUser(prev => (prev ? { ...prev, preferences } : prev))}
      />
      <CharacterKeyShortcutsSettings
        preferences={user?.preferences}
        onSaved={(preferences) => setUser(prev => (prev ? { ...prev, preferences } : prev))}
      />
      <RemoteToolSettings
        preferences={user?.preferences}
        onSaved={(preferences) => setUser(prev => (prev ? { ...prev, preferences } : prev))}
      />
      {/* The notification panel in the header links here (#15408). */}
      <div id={NOTIFICATIONS_ANCHOR} className="scroll-mt-4 space-y-8 md:scroll-mt-6">
        <TicketPushoverSettings />
        <EmailNotificationSettings />
      </div>

      {/* Onboarding */}
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <h2 className="text-lg font-semibold">{t('profilePage.onboarding')}</h2>
        <p className="text-sm text-muted-foreground mt-1 mb-4">
          {t('profilePage.resetTheProductTourToSeeTheWelcomeWalkthroughAgain')}</p>
        {tourResetMsg && (
          <div className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-600 mb-3">
            {tourResetMsg}
          </div>
        )}
        <button
          type="button"
          onClick={() => {
            try {
              localStorage.removeItem('breeze-onboarding-complete');
              setTourResetMsg('Tour reset. It will appear on your next page load.');
              setTimeout(() => setTourResetMsg(undefined), 4000);
            } catch { /* ignore */ }
          }}
          className="rounded-md border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted transition-colors"
        >
          {t('profilePage.restartTour')}</button>
      </div>

      <Dialog
        open={passkeyDialog?.kind === 'add'}
        onClose={closePasskeyDialog}
        title={t('profilePage.addPasskey')}
        labelledBy="passkey-add-dialog-title"
        className="space-y-4 p-6"
      >
        <h3 id="passkey-add-dialog-title" className="text-lg font-semibold">
          {t('profilePage.addPasskey')}
        </h3>
        <form className="space-y-4" onSubmit={event => { event.preventDefault(); void handleAddPasskey(); }}>
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="passkey-name">
              {t('profilePage.passkeyName')}
            </label>
            <input
              id="passkey-name"
              ref={passkeyNameRef}
              type="text"
              value={passkeyName}
              onChange={event => setPasskeyName(event.target.value)}
              placeholder={t('profilePage.macBookTouchID')}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
              disabled={isAddingPasskey}
            />
          </div>
          {!isPasswordless && (
            <div className="space-y-2">
              <label className="text-sm font-medium" htmlFor="passkey-password">
                {t('profilePage.currentPassword')}
              </label>
              <input
                id="passkey-password"
                type="password"
                autoComplete="current-password"
                value={passkeyPassword}
                onChange={event => setPasskeyPassword(event.target.value)}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                disabled={isAddingPasskey}
              />
            </div>
          )}
          {passkeyStepUpFields}
          {passkeyError && <p role="alert" className="text-sm text-destructive">{passkeyError}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={closePasskeyDialog} disabled={isAddingPasskey} className="h-10 rounded-md border px-4 text-sm font-medium">
              {t('common:actions.cancel')}
            </button>
            <button
              type="submit"
              data-testid="passkey-add-confirm"
              disabled={
                isAddingPasskey
                || (!isPasswordless && !passkeyPassword)
                || (passkeyStepUpNeeded
                  && (passkeyStepUpTier === 'password'
                    || (passkeyStepUpTier === 'totp' && passkeyStepUpCode.length !== 6)))
              }
              className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {isAddingPasskey ? t('profilePage.adding') : t('profilePage.addPasskey')}
            </button>
          </div>
        </form>
      </Dialog>
      {passkeyDialog?.kind === 'recovery' && (
        <Dialog open onClose={() => {}} title={t('mFASettings.saveRecoveryCodes', { defaultValue: 'Save your recovery codes' })} labelledBy="passkey-recovery-title" className="p-6">
          <IssuedRecoveryCodes passkey codes={passkeyDialog.codes} onDone={() => setPasskeyDialog(null)} />
        </Dialog>
      )}
      {passkeyDialog?.kind === 'delete' && (
        <ConfirmDialog
          open
          onClose={closePasskeyDialog}
          onConfirm={() => { void handleDeletePasskey(passkeyDialog.passkey.id); }}
          title={t('profilePage.deletePasskeyConfirmTitle')}
          message={<Trans i18nKey="profilePage.deletePasskeyConfirmMessage" ns="settings" values={{ name: passkeyDialog.passkey.name || 'Passkey' }} components={{ strong: <strong className="font-semibold text-foreground" /> }} />}
          confirmLabel={t('profilePage.delete')}
          confirmTestId="passkey-delete-confirm"
          isLoading={mutatingPasskeyId === passkeyDialog.passkey.id}
          confirmDisabled={(!isPasswordless && !passkeyPassword) || (isPasswordless && !hasSsoReauthGrant) || ((deletePasskeyMethod === 'totp' || deletePasskeyMethod === 'sms') && !passkeyFactorCode.trim()) || (deletePasskeyUsesTotp && passkeyFactorCode.trim().length !== 6) || (deletePasskeyMethod === 'passkey' && !deletePasskeyUsesTotp && usePasskeyRecovery && !isMfaRecoveryCode(passkeyFactorCode))}
        >
          <div className="space-y-4">
            {!isPasswordless && (
              <div className="space-y-2">
                <label className="text-sm font-medium" htmlFor="passkey-password">
                  {t('profilePage.currentPassword')}
                </label>
                <input
                  id="passkey-password"
                  type="password"
                  autoComplete="current-password"
                  value={passkeyPassword}
                  onChange={event => setPasskeyPassword(event.target.value)}
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                  disabled={!!mutatingPasskeyId}
                />
              </div>
            )}
            {isPasswordless && !hasSsoReauthGrant && (
              <div className="space-y-2">
                <p className="text-xs text-muted-foreground">{t('profilePage.verifyWithIdpToDeletePasskey')}</p>
                <button
                  type="button"
                  data-testid="passkey-delete-sso-reauth"
                  onClick={() => { void handleSsoReauthStart('delete_passkey'); }}
                  disabled={isStartingSsoReauth || !!mutatingPasskeyId}
                  className="h-9 rounded-md border px-3 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {t('profilePage.deletePasskeySsoReauth')}
                </button>
              </div>
            )}
            {(deletePasskeyMethod === 'totp' || deletePasskeyMethod === 'sms' || deletePasskeyUsesTotp || (deletePasskeyMethod === 'passkey' && usePasskeyRecovery)) && (
              <div className="space-y-2">
                <label className="text-sm font-medium" htmlFor="passkey-factor-code">
                  {deletePasskeyUsesTotp
                    ? t('stepUpPrompt.authenticatorCode')
                    : deletePasskeyMethod === 'passkey'
                      ? t('profilePage.recoveryCode', { defaultValue: 'Recovery code' })
                      : t('profilePage.factorProofLabel', { defaultValue: 'Current MFA code or recovery code' })}
                </label>
                {deletePasskeyMethod === 'passkey' && !deletePasskeyUsesTotp && (
                  <p className="text-xs text-muted-foreground">
                    {t('profilePage.passkeyRecoveryCodeHint', {
                      defaultValue: 'Enter an unused recovery code.',
                    })}
                  </p>
                )}
                <div className="flex gap-2">
                  <input
                    id="passkey-factor-code"
                    data-testid="passkey-factor-code"
                    inputMode="text"
                    autoComplete="one-time-code"
                    value={passkeyFactorCode}
                    onChange={event => setPasskeyFactorCode(event.target.value)}
                    className="h-10 min-w-0 flex-1 rounded-md border bg-background px-3 text-sm"
                    disabled={!!mutatingPasskeyId}
                  />
                  {deletePasskeyMethod === 'sms' && (
                    <button
                      type="button"
                      onClick={() => { void handleSendRecoveryStepUpCode(); }}
                      disabled={!!mutatingPasskeyId}
                      className="h-10 rounded-md border px-3 text-sm font-medium"
                    >
                      {t('mFASettings.sendCode', { defaultValue: 'Send code' })}
                    </button>
                  )}
                </div>
              </div>
            )}
            {/* #10650: the authenticator backup, for the user deleting the
                passkey they lost. Exclusive with the recovery-code road. */}
            {deletePasskeyTotpAvailable && !usePasskeyRecovery && (
              <button
                type="button"
                data-testid={passkeyDeleteUseTotp ? 'passkey-delete-use-passkey' : 'passkey-delete-use-totp'}
                className="block text-sm text-primary underline underline-offset-4"
                disabled={!!mutatingPasskeyId}
                onClick={() => { setPasskeyDeleteUseTotp(!passkeyDeleteUseTotp); setPasskeyFactorCode(''); setPasskeyError(undefined); }}
              >
                {passkeyDeleteUseTotp ? t('stepUpPrompt.usePasskeyInstead') : t('stepUpPrompt.switchToAuthenticatorCode')}
              </button>
            )}
            {deletePasskeyMethod === 'passkey' && !deletePasskeyUsesTotp && (
              <button type="button" className="text-sm text-primary underline underline-offset-4" disabled={!!mutatingPasskeyId} onClick={() => { setUsePasskeyRecovery(!usePasskeyRecovery); setPasskeyFactorCode(''); setPasskeyError(undefined); }}>
                {usePasskeyRecovery ? t('profilePage.usePasskeyVerification', { defaultValue: 'Use passkey verification instead' }) : t('profilePage.useRecoveryCode', { defaultValue: 'Can’t access your passkey? Use a recovery code' })}
              </button>
            )}
            {passkeySuccess && <p role="status" className="text-sm text-emerald-600">{passkeySuccess}</p>}
            {passkeyError && <p role="alert" className="text-sm text-destructive">{passkeyError}</p>}
          </div>
        </ConfirmDialog>
      )}
    </div>
    </UnsavedFormsContext.Provider>
  );
}
