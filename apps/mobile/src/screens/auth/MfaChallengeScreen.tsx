import { useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import {
  AccessibilityInfo,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { store, useAppDispatch, useAppSelector } from '../../store';
import {
  clearMfaChallenge,
  isMfaSessionExpired,
  mfaSessionExpired,
  verifyMfaAsync,
} from '../../store/authSlice';
import { sendMfaSms } from '../../services/api';
import { useApprovalTheme, palette, radii, spacing, type } from '../../theme';
import { Spinner } from '../../components/Spinner';
import { haptic } from '../../lib/motion';
import {
  getInitialNativeMfaMethod,
  getSupportedNativeMfaMethods,
  normalizeNativeMfaInput,
  normalizeNativeMfaSubmission,
  shouldAutoSubmitMfa,
  type NativeMfaMethod,
} from './mfaChallengePresentation';
import {
  createSmsCodeSender,
  initialSmsCodeState,
  resendLabel,
  resendWaitSeconds,
  smsSubtitle,
} from './smsCodeSender';

export function MfaChallengeScreen() {
  const theme = useApprovalTheme('dark');
  const dispatch = useAppDispatch();
  const { isLoading, error, mfaChallenge } = useAppSelector((state) => state.auth);

  const [code, setCode] = useState('');
  const [sms, setSms] = useState(initialSmsCodeState);
  const [now, setNow] = useState(() => Date.now());
  const [smsSender] = useState(() =>
    createSmsCodeSender({
      send: sendMfaSms,
      now: Date.now,
      onState: (next) => {
        setNow(Date.now());
        setSms(next);
      },
      isExpired: isMfaSessionExpired,
      // While a code is being checked, that answer decides: a check that
      // succeeds also uses up the challenge.
      onExpired: (tempToken) => {
        if (!store.getState().auth.isLoading) dispatch(mfaSessionExpired({ tempToken }));
      },
    }),
  );
  const supportedMethods = useMemo(
    () => getSupportedNativeMfaMethods(mfaChallenge),
    [mfaChallenge],
  );
  const initialMethod = mfaChallenge
    ? getInitialNativeMfaMethod(mfaChallenge, supportedMethods) ?? 'totp'
    : 'totp';
  const [selectedMethod, setSelectedMethod] = useState<NativeMfaMethod>(initialMethod);
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const autoSubmittedRef = useRef(false);

  const isSms = selectedMethod === 'sms';
  const isRecovery = selectedMethod === 'recovery';

  useEffect(() => {
    if (!mfaChallenge) return;
    const next = getInitialNativeMfaMethod(mfaChallenge, supportedMethods);
    if (next) setSelectedMethod(next);
  }, [mfaChallenge, supportedMethods]);

  useEffect(() => {
    if (isSms && mfaChallenge?.tempToken) smsSender.sendFirst(mfaChallenge.tempToken);
  }, [isSms, mfaChallenge?.tempToken, smsSender]);

  const resendWait = resendWaitSeconds(sms, now);
  const waiting = resendWait > 0;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [waiting]);

  useEffect(() => {
    if (error) AccessibilityInfo.announceForAccessibility(error);
  }, [error]);

  const smsError = isSms ? sms.error : null;
  useEffect(() => {
    if (smsError) AccessibilityInfo.announceForAccessibility(smsError);
  }, [smsError]);

  useEffect(() => {
    const t = setTimeout(() => inputRef.current?.focus(), 250);
    return () => clearTimeout(t);
  }, []);

  // #5115: submit automatically once a full authenticator code is present,
  // instead of requiring a manual Verify tap after the sixth digit.
  // `autoSubmittedRef` is the debounce — it stops paste/autofill (which can
  // deliver all 6 digits in a single onChangeText call) from firing twice,
  // and resets once the code is no longer complete so a retry after a
  // failed verify can still auto-submit.
  useEffect(() => {
    if (code.length !== 6) {
      autoSubmittedRef.current = false;
      return;
    }
    if (
      !shouldAutoSubmitMfa({
        method: selectedMethod,
        codeLength: code.length,
        alreadyAutoSubmitted: autoSubmittedRef.current,
      })
    ) {
      return;
    }
    autoSubmittedRef.current = true;
    void handleVerify();
  }, [code, selectedMethod]);

  if (!mfaChallenge) {
    return null;
  }

  if (supportedMethods.length === 0) {
    return (
      <SafeAreaView style={[styles.container, { backgroundColor: theme.bg0 }]}>
        <View style={styles.scrollContent}>
          <Text style={[type.title, { color: theme.textHi, textAlign: 'center' }]}>Continue on the web</Text>
          <Text style={[type.body, { color: theme.textMd, textAlign: 'center', marginTop: spacing[3] }]}>
            This account requires a passkey, which this version of the mobile app cannot complete. Restart sign-in in a web browser.
          </Text>
          <Pressable onPress={handleCancel} style={styles.secondaryButton}>
            <Text style={[type.bodyMd, { color: theme.textHi }]}>Sign in with a different account</Text>
          </Pressable>
        </View>
      </SafeAreaView>
    );
  }

  function handleChangeCode(value: string) {
    setCode(normalizeNativeMfaInput(selectedMethod, value));
  }

  async function handleVerify() {
    const submittedCode = normalizeNativeMfaSubmission(selectedMethod, code);
    if (!mfaChallenge || (isRecovery ? submittedCode.length === 0 : submittedCode.length !== 6)) return;
    haptic.tap();
    // #5104: without this, the number pad survives the navigator swap to the
    // Home screen and sits over it until the user manually dismisses it —
    // same pattern as ApprovalGate.tsx's takeover dismiss.
    Keyboard.dismiss();
    dispatch(verifyMfaAsync({ code: submittedCode, tempToken: mfaChallenge.tempToken, method: selectedMethod }));
  }

  function handleResend() {
    if (!mfaChallenge) return;
    haptic.tap();
    smsSender.resend(mfaChallenge.tempToken);
  }

  function handleCancel() {
    setCode('');
    dispatch(clearMfaChallenge());
  }

  const canSubmit = (isRecovery ? code.trim().length > 0 : code.length === 6) && !isLoading;
  const resendDisabled = waiting || sms.phase === 'sending' || isLoading;
  const subtitle = isRecovery
    ? 'Enter one of your recovery codes.'
    : isSms
    ? smsSubtitle(sms, mfaChallenge.phoneLast4)
    : 'Enter the 6-digit code from your authenticator app.';

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.bg0 }]}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={styles.keyboardView}
      >
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.header}>
            <Text
              style={[type.title, { color: theme.textHi, textAlign: 'center' }]}
            >
              Two-factor verification
            </Text>
            <Text
              style={[
                type.body,
                {
                  color: theme.textMd,
                  textAlign: 'center',
                  marginTop: spacing[2],
                  paddingHorizontal: spacing[4],
                },
              ]}
            >
              {subtitle}
            </Text>
          </View>

          <View
            style={[
              styles.card,
              { backgroundColor: theme.bg1, borderColor: theme.border },
            ]}
          >
            {supportedMethods.length > 1 ? (
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2], marginBottom: spacing[4] }}>
                {supportedMethods.map((method) => (
                  <Pressable
                    key={method}
                    testID={`mfa-method-${method}`}
                    onPress={() => { setSelectedMethod(method); setCode(''); }}
                    style={{
                      borderWidth: 1,
                      borderColor: selectedMethod === method ? theme.brand : theme.border,
                      borderRadius: radii.md,
                      paddingHorizontal: spacing[3],
                      paddingVertical: spacing[2],
                    }}
                  >
                    <Text style={[type.meta, { color: theme.textHi }]}>
                      {{ totp: 'Authenticator', sms: 'Text message', recovery: 'Recovery code' }[method]}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
            <Text style={[type.metaCaps, { color: theme.textLo }]}>
              {isRecovery ? 'RECOVERY CODE' : 'VERIFICATION CODE'}
            </Text>
            <View
              style={[
                styles.inputWrap,
                { backgroundColor: theme.bg2 },
              ]}
            >
              <TextInput
                ref={inputRef}
                value={code}
                onChangeText={handleChangeCode}
                accessibilityLabel={isRecovery ? 'Recovery code' : 'Verification code'}
                keyboardType={isRecovery ? 'default' : 'number-pad'}
                autoComplete="one-time-code"
                textContentType="oneTimeCode"
                maxLength={isRecovery ? 64 : 6}
                placeholder={isRecovery ? 'ABCD-1234' : '123456'}
                placeholderTextColor={theme.textLo}
                onSubmitEditing={handleVerify}
                returnKeyType="go"
                style={[
                  type.mono,
                  {
                    color: theme.textHi,
                    padding: spacing[4],
                    minHeight: 48,
                    flex: 1,
                    fontSize: 22,
                    // type.mono's lineHeight (22) is sized for its own 14pt
                    // fontSize, not this input's 22pt override — left as-is
                    // it gives zero headroom above the font size, and iOS
                    // clips glyphs from the top when that happens. 28 matches
                    // the app's own 22pt/28 line-height pairing (type.title).
                    lineHeight: 28,
                    letterSpacing: isRecovery ? 1 : 6,
                    textAlign: 'center',
                  },
                ]}
              />
            </View>

            {error ? (
              <View
                style={[
                  styles.errorBlock,
                  {
                    backgroundColor: palette.deny.wash,
                    borderColor: palette.deny.base,
                  },
                ]}
              >
                <Text style={[type.meta, { color: theme.textHi }]}>{error}</Text>
              </View>
            ) : null}
            {smsError ? (
              <View
                style={[
                  styles.errorBlock,
                  {
                    backgroundColor: palette.deny.wash,
                    borderColor: palette.deny.base,
                  },
                ]}
              >
                <Text style={[type.meta, { color: theme.textHi }]}>
                  {smsError}
                </Text>
              </View>
            ) : null}

            <Pressable
              onPress={handleVerify}
              disabled={!canSubmit}
              style={({ pressed }) => [
                styles.primaryButton,
                {
                  backgroundColor: theme.brand,
                  opacity: !canSubmit ? 0.5 : pressed ? 0.85 : 1,
                },
              ]}
            >
              {isLoading ? (
                <Spinner size={18} color={palette.dark.textHi} />
              ) : (
                <Text style={[type.bodyMd, { color: palette.dark.textHi }]}>
                  Verify
                </Text>
              )}
            </Pressable>

            {isSms && (
              <Pressable
                onPress={handleResend}
                disabled={resendDisabled}
                accessibilityRole="button"
                accessibilityState={{ disabled: resendDisabled }}
                style={({ pressed }) => [
                  styles.secondaryButton,
                  {
                    backgroundColor: theme.bg2,
                    opacity:
                      resendDisabled ? 0.5 : pressed ? 0.85 : 1,
                  },
                ]}
              >
                <Text style={[type.bodyMd, { color: theme.textHi }]}>
                  {resendLabel(sms, now)}
                </Text>
              </Pressable>
            )}

            <Pressable
              onPress={handleCancel}
              disabled={isLoading}
              style={({ pressed }) => ({
                marginTop: spacing[3],
                paddingVertical: spacing[3],
                alignItems: 'center',
                opacity: isLoading ? 0.5 : pressed ? 0.7 : 1,
              })}
            >
              <Text style={[type.meta, { color: theme.textMd }]}>
                Sign in with a different account
              </Text>
            </Pressable>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  keyboardView: { flex: 1 },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: spacing[6],
  },
  header: {
    alignItems: 'center',
    marginBottom: spacing[8],
  },
  card: {
    padding: spacing[6],
    borderRadius: radii.lg,
    borderWidth: 1,
  },
  inputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: radii.md,
    marginTop: spacing[2],
  },
  errorBlock: {
    marginTop: spacing[4],
    padding: spacing[3],
    borderRadius: radii.md,
    borderWidth: 1,
  },
  primaryButton: {
    marginTop: spacing[6],
    paddingVertical: spacing[5],
    borderRadius: radii.lg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryButton: {
    marginTop: spacing[3],
    paddingVertical: spacing[5],
    borderRadius: radii.lg,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
