import { memo } from 'react';
import { Pressable, ScrollView, Text, useWindowDimensions, View } from 'react-native';
import Animated, { FadeIn } from 'react-native-reanimated';

import type { UnsentMessage } from '../../../store/aiChatSlice';
import { useApprovalTheme, spacing, radii, type } from '../../../theme';
import { unsentCopy } from '../turnState';

interface Props {
  content: string;
}

// User messages: subtle Surface-2 pill, right-aligned. Asymmetric with the
// AI canvas treatment by design (DESIGN.md "AI is canvas, user is bubble").
export const UserMessage = memo(function UserMessage({ content }: Props) {
  const theme = useApprovalTheme('dark');
  return (
    <Animated.View
      entering={FadeIn.duration(180)}
      style={{
        paddingHorizontal: spacing[6],
        marginTop: spacing[5],
        alignItems: 'flex-end',
      }}
    >
      <View
        style={{
          maxWidth: '82%',
          backgroundColor: theme.bg2,
          borderRadius: radii.lg,
          paddingHorizontal: spacing[4],
          paddingVertical: spacing[3],
        }}
      >
        <Text style={[type.body, { color: theme.textHi }]}>{content}</Text>
      </View>
    </Animated.View>
  );
});

interface UnsentProps {
  messages: UnsentMessage[];
  onRetry: (id: string) => void;
}

/**
 * The messages that did not go out, between the conversation and the text box:
 * they are in no stored conversation, so they have no place in its order, and
 * here they stay in view. Scrolls when they would take too much of the screen.
 */
export function UnsentMessages({ messages, onRetry }: UnsentProps) {
  const theme = useApprovalTheme('dark');
  const { height } = useWindowDimensions();
  if (messages.length === 0) return null;
  return (
    <ScrollView
      testID="unsent-messages"
      style={{ flexGrow: 0, maxHeight: height * 0.3 }}
      contentContainerStyle={{ paddingBottom: spacing[3] }}
      keyboardShouldPersistTaps="handled"
    >
      {messages.map((m) => (
        <View key={m.id}>
          <UserMessage content={m.content} />
          <View style={{ paddingHorizontal: spacing[6], alignItems: 'flex-end' }}>
            <Text
              style={[
                type.meta,
                { color: m.state === 'checking' ? theme.textMd : theme.deny, marginTop: spacing[2], textAlign: 'right' },
              ]}
            >
              {unsentCopy(m)}
            </Text>
            {m.state === 'checking' ? null : (
              <Pressable
                onPress={() => onRetry(m.id)}
                hitSlop={4}
                accessibilityRole="button"
                accessibilityLabel={`${m.needsNewChat ? 'Send in a new chat' : 'Retry'}: ${m.content}`}
                style={{ minHeight: 44, justifyContent: 'center' }}
              >
                <Text style={[type.bodyMd, { color: theme.brand }]}>
                  {m.needsNewChat ? 'Send in a new chat' : 'Retry'}
                </Text>
              </Pressable>
            )}
          </View>
        </View>
      ))}
    </ScrollView>
  );
}
