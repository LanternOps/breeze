import { useEffect, useRef, useState } from 'react';
import { Linking, Platform, Pressable, Text, View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import * as LocalAuthentication from 'expo-local-authentication';
import { useApprovalTheme, type, spacing, radii, palette } from '../../../theme';
import { haptic } from '../../../lib/motion';
import { HoldToConfirm } from './HoldToConfirm';
import { DenyReasonSheet } from './DenyReasonSheet';
import { useAppDispatch } from '../../../store';
import { whileConfirming } from '../whileConfirming';
import { captureRequestId, type CapturedRequestId } from '../decisionTarget';
import {
  classifyAuthFailure,
  classifyPreAuth,
  type AuthFailureKind,
} from '../authOutcome';
import { withBiometricPrompt } from '../../../services/biometricPromptState';

/** How long the buttons ignore presses after a request took the page by itself. */
export const SWAP_PAUSE_MS = 700;

interface Props {
  // The approval the user is looking at right now (live prop). We snapshot
  // it via captureRequestId() at press time and thread the branded value
  // back through onApprove/onDeny so a focus swap during the (multi-second)
  // biometric prompt can't rebind consent to a different request. The brand
  // makes passing the live id straight through a compile error. See PR #696
  // Critical #3 / decisionTarget.ts.
  requestId: string;
  isRecursive: boolean;
  inFlight: 'approve' | 'deny' | null;
  /**
   * This request just took the place of another one, unasked. Presses are
   * ignored, because they were meant for the other, and the buttons fade in
   * for as long, so that they look new and not broken.
   */
  settling?: boolean;
  /** Approve button label — flow-type aware (e.g. "Allow" for uac_intercept). */
  approveLabel?: string;
  /** Hold-to-confirm label for the recursive self-approval path. */
  holdLabel?: string;
  onApprove: (requestId: CapturedRequestId) => void;
  onDeny: (requestId: CapturedRequestId, reason?: string) => void;
  /** W03: the script-proposal card blocks Approve until every STRICT pattern
   *  is acknowledged by a permitted approver. Deny stays available. */
  approveDisabled?: boolean;
  /** The deny reason is relayed to the end user (uac_intercept / PAM). */
  denyShownToEndUser?: boolean;
}

const PASSCODE_FALLBACK_CODES = new Set(['not_enrolled', 'passcode_not_set']);

export function ApprovalButtons({
  requestId,
  isRecursive,
  inFlight,
  settling = false,
  approveLabel = 'Approve',
  holdLabel = 'Hold to approve',
  onApprove,
  onDeny,
  approveDisabled = false,
  denyShownToEndUser = false,
}: Props) {
  const theme = useApprovalTheme('dark');
  const [denyOpen, setDenyOpen] = useState(false);
  const [authMessage, setAuthMessage] = useState<string | null>(null);
  // Kind of the last auth failure — drives the extra "open settings" action
  // for the no-authenticator case (issue #3117).
  const [authKind, setAuthKind] = useState<AuthFailureKind | null>(null);
  // Snapshot of the request id at the moment Deny was tapped — the deny
  // reason sheet stays open across re-renders, so reading the live prop in
  // its onSubmit would have the same focus-swap hazard as approve.
  const dispatch = useAppDispatch();
  const promptOpenRef = useRef(false);
  const fade = useSharedValue(settling ? 0.3 : 1);
  useEffect(() => {
    fade.value = withTiming(1, { duration: SWAP_PAUSE_MS });
  }, []);
  const fadeStyle = useAnimatedStyle(() => ({ opacity: fade.value }));
  const denyTargetRef = useRef<CapturedRequestId>(captureRequestId(requestId));

  async function authenticateWithPasscode(): Promise<LocalAuthentication.LocalAuthenticationResult> {
    return await withBiometricPrompt(() =>
      LocalAuthentication.authenticateAsync({
        promptMessage: 'Confirm to approve',
        disableDeviceFallback: false,
      })
    );
  }

  // From the press until the prompt has ended the request counts as being
  // confirmed. A second press meanwhile would end the mark of the first.
  async function handleApprovePress() {
    if (settling || promptOpenRef.current) return;
    promptOpenRef.current = true;
    try {
      await whileConfirming(dispatch, requestId, confirmAndApprove);
    } finally {
      promptOpenRef.current = false;
    }
  }

  async function confirmAndApprove() {
    // Bind consent BEFORE the biometric modal. This branded local survives
    // any re-render/focus swap that happens while the OS prompt is up.
    const target = captureRequestId(requestId);
    haptic.tap();
    setAuthMessage(null);
    setAuthKind(null);

    let hasHw = false;
    let enrolled = false;
    // null = probe failed; don't block the attempt on a probe error — the
    // prompt's own error code (classifyAuthFailure) is the backstop.
    let enrolledLevel: number | null = null;
    try {
      hasHw = await LocalAuthentication.hasHardwareAsync();
      enrolled = await LocalAuthentication.isEnrolledAsync();
      enrolledLevel = await LocalAuthentication.getEnrolledLevelAsync();
    } catch (err) {
      console.warn('[ApprovalButtons] biometric hardware probe failed', err);
      hasHw = false;
      enrolled = false;
      enrolledLevel = null;
    }

    // No authenticator enrolled at all (no biometric, no PIN/pattern/
    // password): the prompt is doomed — Android fails it immediately with
    // "Authentication failed. Try again.", which misreads a permanent
    // configuration state as a transient failure (issue #3117). Skip the
    // prompt and show setup guidance instead.
    const preAuth = classifyPreAuth(enrolledLevel);
    if (preAuth) {
      setAuthMessage(preAuth.message);
      setAuthKind(preAuth.kind);
      return;
    }

    // authenticateAsync / authenticateWithPasscode can REJECT (another
    // auth already in progress, Android activity-not-found, native module
    // error) — not just resolve {success:false}. Unguarded, that rejection
    // escapes as an unhandled promise rejection: no onApprove, no message.
    // The user taps Approve on a consent action and nothing happens with
    // zero feedback (#746 Issue 1). Catch it and surface a failure.
    try {
      if (!hasHw || !enrolled) {
        const r = await authenticateWithPasscode();
        if (r.success) { onApprove(target); return; }
        handleAuthFailure(r);
        return;
      }

      // Marked as our own prompt so the app lock does not flash its privacy
      // cover for the `inactive` the sheet causes (services/biometricPromptState).
      const r = await withBiometricPrompt(() =>
        LocalAuthentication.authenticateAsync({
          promptMessage: 'Approve this request',
          cancelLabel: 'Cancel',
          disableDeviceFallback: false,
        })
      );
      if (r.success) { onApprove(target); return; }

      const code = (r as { error?: string }).error;
      if (code && PASSCODE_FALLBACK_CODES.has(code)) {
        const fallback = await authenticateWithPasscode();
        if (fallback.success) { onApprove(target); return; }
        handleAuthFailure(fallback);
        return;
      }
      handleAuthFailure(r);
    } catch (err) {
      console.warn('[ApprovalButtons] biometric auth threw', err);
      setAuthMessage('Authentication failed. Try again.');
      setAuthKind('failed');
    }
  }

  function handleAuthFailure(result: LocalAuthentication.LocalAuthenticationResult) {
    // Only user_cancel is a justified silent no-op. system_cancel /
    // app_cancel (OS/app interrupted the prompt — e.g. a second push
    // mid-confirmation) now surface an actionable retry instead of being
    // swallowed (#746 Issue 2). Classification is unit-tested in
    // authOutcome.test.ts.
    const { kind, message } = classifyAuthFailure((result as { error?: string }).error);
    setAuthMessage(message);
    setAuthKind(message === null ? null : kind);
  }

  async function openSecuritySettings() {
    // Android exposes the lock-screen setup screen directly. There is no
    // public iOS equivalent (App-Prefs: URLs are private API), so the link
    // is Android-only — iOS gets the plain guidance copy.
    try {
      await Linking.sendIntent('android.settings.SECURITY_SETTINGS');
    } catch (err) {
      // Some OEM ROMs / work profiles don't resolve this intent. Don't
      // fall back to Linking.openSettings() — that opens Breeze's own
      // app-info page, which has no lock-screen setup and would silently
      // send the user to the wrong place. Surface manual guidance instead.
      console.warn('[ApprovalButtons] could not open security settings', err);
      setAuthMessage(
        'Could not open settings. Open your device Settings > Security to set up a screen lock, then try again.',
      );
    }
  }

  return (
    <View>
      {authMessage ? (
        <Text
          style={[
            type.meta,
            { color: theme.deny, paddingHorizontal: spacing[6], marginBottom: spacing[2] },
          ]}
        >
          {authMessage}
        </Text>
      ) : null}
      {authMessage && authKind === 'no_authenticator' && Platform.OS === 'android' ? (
        <Pressable
          onPress={openSecuritySettings}
          hitSlop={8}
          style={{ paddingHorizontal: spacing[6], marginBottom: spacing[2], alignSelf: 'flex-start' }}
        >
          <Text style={[type.meta, { color: theme.textHi, textDecorationLine: 'underline' }]}>
            Open security settings
          </Text>
        </Pressable>
      ) : null}
      <Animated.View style={[{ flexDirection: 'row', paddingHorizontal: spacing[6], gap: spacing[3] }, fadeStyle]}>
        <Pressable
          onPress={() => { denyTargetRef.current = captureRequestId(requestId); haptic.tap(); setDenyOpen(true); }}
          disabled={inFlight !== null || settling}
          accessibilityRole="button"
          style={({ pressed }) => ({
            flex: 1,
            paddingVertical: spacing[5],
            borderRadius: radii.lg,
            backgroundColor: pressed ? theme.bg3 : theme.bg2,
            alignItems: 'center',
            opacity: inFlight === 'deny' ? 0.6 : 1,
          })}
        >
          <Text style={[type.bodyMd, { color: theme.textHi }]}>Deny</Text>
        </Pressable>

        {isRecursive ? (
          <View style={{ flex: 1.4, opacity: approveDisabled ? 0.4 : 1 }} pointerEvents={approveDisabled || settling ? 'none' : 'auto'}>
            <HoldToConfirm label={holdLabel} onComplete={handleApprovePress} />
          </View>
        ) : (
          <Pressable
            onPress={handleApprovePress}
            disabled={inFlight !== null || approveDisabled || settling}
            accessibilityRole="button"
            style={({ pressed }) => ({
              flex: 1.4,
              paddingVertical: spacing[5],
              borderRadius: radii.lg,
              backgroundColor: pressed ? palette.approve.pressed : theme.approve,
              alignItems: 'center',
              opacity: inFlight === 'approve' ? 0.6 : 1,
            })}
          >
            <Text style={[type.bodyMd, { color: palette.approve.onBase }]}>{approveLabel}</Text>
          </Pressable>
        )}
      </Animated.View>

      <DenyReasonSheet
        visible={denyOpen}
        showsToEndUser={denyShownToEndUser}
        onCancel={() => setDenyOpen(false)}
        onSubmit={(reason) => { setDenyOpen(false); onDeny(denyTargetRef.current, reason); }}
      />
    </View>
  );
}
