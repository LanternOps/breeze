import { Alert, Pressable, Text, View } from 'react-native';

import { radii, spacing, type, useApprovalTheme } from '../../../theme';
import { takeoverConfirmation } from '../assistThreadCopy';
import type { useTicketLive } from '../useTicketLive';

export function AssistLiveBar({ live }: { live: ReturnType<typeof useTicketLive> }) {
  const theme = useApprovalTheme();
  if (!live) return null;
  const { line, action, actionLabel } = live.copy;

  function onPress() {
    if (!live || !action || !actionLabel) return;
    const run = live.actions[action];
    if (action === 'take_over') {
      Alert.alert(actionLabel, takeoverConfirmation.message, [
        { text: takeoverConfirmation.cancel, style: 'cancel' },
        { text: actionLabel, onPress: () => void run() },
      ]);
    } else {
      void run();
    }
  }

  return (
    <View style={{
      flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing[2],
      marginTop: spacing[4], padding: spacing[2], borderRadius: radii.md, backgroundColor: theme.bg2,
    }}>
      {line ? <Text style={[type.meta, { flexGrow: 1, color: theme.textMd }]}>{line}</Text> : null}
      {action && actionLabel ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={actionLabel}
          testID="assist-live-action"
          onPress={onPress}
          style={({ pressed }) => ({ padding: spacing[3], opacity: pressed ? 0.6 : 1 })}
        >
          <Text style={[type.bodyMd, { color: theme.brand }]}>{actionLabel}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
