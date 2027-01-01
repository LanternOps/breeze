import * as LocalAuthentication from 'expo-local-authentication';

import { withBiometricPrompt } from './biometricPromptState';

/**
 * Get the available biometric types on the device
 */
export async function getBiometricTypes(): Promise<LocalAuthentication.AuthenticationType[]> {
  try {
    return await LocalAuthentication.supportedAuthenticationTypesAsync();
  } catch (error) {
    console.error('Error getting biometric types:', error);
    return [];
  }
}

/**
 * Get a human-readable name for the available biometric type
 */
export async function getBiometricTypeName(): Promise<string> {
  const types = await getBiometricTypes();

  if (types.includes(LocalAuthentication.AuthenticationType.FACIAL_RECOGNITION)) {
    return 'Face ID';
  }

  if (types.includes(LocalAuthentication.AuthenticationType.FINGERPRINT)) {
    return 'Fingerprint';
  }

  if (types.includes(LocalAuthentication.AuthenticationType.IRIS)) {
    return 'Iris';
  }

  return 'Biometrics';
}

/**
 * Authenticate using biometrics
 */
export async function authenticateWithBiometrics(
  promptMessage?: string
): Promise<boolean> {
  try {
    const biometricName = await getBiometricTypeName();

    // Marked as our own prompt so the app lock does not raise its privacy
    // cover for the `inactive` the sheet causes (services/biometricPromptState).
    const result = await withBiometricPrompt(() =>
      LocalAuthentication.authenticateAsync({
        promptMessage: promptMessage || `Authenticate with ${biometricName}`,
        cancelLabel: 'Cancel',
        fallbackLabel: 'Use Passcode',
        disableDeviceFallback: false,
      })
    );

    if (result.success) {
      return true;
    }

    if ('error' in result) {
      if (result.error === 'user_cancel') {
        console.log('User cancelled biometric authentication');
      } else if (result.error === 'not_enrolled') {
        console.log('No biometrics enrolled');
      } else if (result.error === 'lockout') {
        console.log('Biometric authentication locked out');
      } else {
        console.log('Biometric authentication failed:', result.error);
      }
    }

    return false;
  } catch (error) {
    console.error('Error during biometric authentication:', error);
    return false;
  }
}

/**
 * Get the security level of the device
 */
export async function getSecurityLevel(): Promise<LocalAuthentication.SecurityLevel> {
  // Deliberately does NOT swallow, unlike its neighbours in this file.
  //
  // Its only caller is the app lock (navigation/AppLockGate.tsx), where
  // `SecurityLevel.NONE` means "this device has no authenticator, so do not
  // lock" — an unlock. Returning NONE on a failed check would therefore turn a
  // transient native error into a silent bypass of a security control, and
  // would do it invisibly: the caller's own `.catch` could never fire, so the
  // fail-open would look defended. Let it throw so the caller can tell "no
  // authenticator exists" from "I could not find out" and fail closed.
  return LocalAuthentication.getEnrolledLevelAsync();
}
