import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { useApprovalTheme, type, spacing } from '../../../theme';
import { expiryLabel, remainingFraction, spokenExpiryLabel } from '../approvalTime';
import { useServerNow } from '../useServerNow';
import { CountdownRing } from './CountdownRing';

interface Props {
  createdAt: string;
  expiresAt: string;
  /** Shown inside the ring. */
  children?: ReactNode;
}

/**
 * How long the request still waits: the ring, and the same in words. Only
 * shows it; the sweep in useApprovalQueueSync decides that a request expired.
 */
export function ApprovalExpiry({ createdAt, expiresAt, children }: Props) {
  const theme = useApprovalTheme('dark');
  const now = useServerNow();
  return (
    <View
      accessible
      accessibilityLabel={spokenExpiryLabel(expiresAt, now)}
      style={{ flex: 1, flexDirection: 'row', alignItems: 'center', marginRight: spacing[3] }}
    >
      <CountdownRing fraction={remainingFraction(createdAt, expiresAt, now)}>{children}</CountdownRing>
      <Text testID="approval-expiry" style={[type.meta, { color: theme.textHi, flexShrink: 1, marginLeft: spacing[3] }]}>
        {expiryLabel(expiresAt, now)}
      </Text>
    </View>
  );
}
