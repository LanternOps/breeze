import { Pressable, Text, View } from 'react-native';
import { useApprovalTheme, type, spacing, radii } from '../../../theme';

interface Props {
  text: string;
  actionLabel?: string;
  onAction?: () => void;
  onDismiss?: () => void;
  testID?: string;
}

/** A line above the approval on screen, about another request. Stays until it is dismissed or outdated. */
export function ApprovalNoticeLine({ text, actionLabel, onAction, onDismiss, testID }: Props) {
  const theme = useApprovalTheme('dark');
  return (
    <View
      testID={testID}
      style={{
        marginHorizontal: spacing[6],
        marginTop: spacing[3],
        padding: spacing[3],
        borderRadius: radii.md,
        backgroundColor: theme.bg2,
        borderColor: theme.border,
        borderWidth: 1,
      }}
    >
      <Text style={[type.meta, { color: theme.textHi }]}>{text}</Text>
      {onAction || onDismiss ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing[5], marginTop: spacing[2] }}>
          {onAction && actionLabel ? (
            <Pressable onPress={onAction} hitSlop={12} accessibilityRole="button">
              <Text style={[type.meta, { color: theme.brand }]}>{actionLabel}</Text>
            </Pressable>
          ) : null}
          {onDismiss ? (
            <Pressable onPress={onDismiss} hitSlop={12} accessibilityRole="button">
              <Text style={[type.meta, { color: theme.textMd }]}>Dismiss</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
