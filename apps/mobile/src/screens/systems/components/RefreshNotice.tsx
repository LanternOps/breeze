import { Pressable, Text, View } from 'react-native';

import { useApprovalTheme, palette, spacing, type } from '../../../theme';

interface Props {
  text: string;
  /** Omit where another try cannot help. */
  onRetry?: () => void;
  busy?: boolean;
}

/** Says that what is on screen could not be refreshed, and offers another try. */
export function RefreshNotice({ text, onRetry, busy = false }: Props) {
  const theme = useApprovalTheme('dark');
  return (
    <View style={{ marginBottom: spacing[4] }}>
      <Text accessibilityLiveRegion="polite" style={[type.meta, { color: palette.warning.base }]}>
        {text}
      </Text>
      {onRetry ? (
        <Pressable
          onPress={onRetry}
          disabled={busy}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityState={{ disabled: busy, busy }}
          style={{ paddingVertical: spacing[2], alignSelf: 'flex-start', opacity: busy ? 0.5 : 1 }}
        >
          <Text style={[type.bodyMd, { color: theme.brand }]}>Try again</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
