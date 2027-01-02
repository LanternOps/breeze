import { useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, Pressable, Text, TextInput, View } from 'react-native';
import { useApprovalTheme, type, spacing, radii, palette } from '../../../theme';
import { DENY_REASON_MAX_LENGTH, DENY_REASON_SHOWN_TO_END_USER_HINT } from '../approvalCopy';

interface Props {
  visible: boolean;
  onCancel: () => void;
  onSubmit: (reason: string | undefined) => void;
  /** True when the reason is relayed to the end user (PAM elevation). */
  showsToEndUser?: boolean;
}

export function DenyReasonSheet({ visible, onCancel, onSubmit, showsToEndUser = false }: Props) {
  const theme = useApprovalTheme('dark');
  const [reason, setReason] = useState('');

  function handleCancel() {
    setReason('');
    onCancel();
  }

  function handleSubmit() {
    const trimmed = reason.trim() || undefined;
    setReason('');
    onSubmit(trimmed);
  }

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={handleCancel}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={{ flex: 1 }}
      >
        <Pressable
          style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.55)', justifyContent: 'flex-end' }}
          onPress={handleCancel}
        >
          <Pressable
            onPress={(e) => e.stopPropagation()}
            style={{
              backgroundColor: theme.bg1,
              borderTopLeftRadius: radii.xl,
              borderTopRightRadius: radii.xl,
              padding: spacing[6],
              paddingBottom: spacing[10],
            }}
          >
            <Text style={[type.title, { color: theme.textHi }]}>Why deny?</Text>
            <Text style={[type.meta, { color: theme.textMd, marginTop: spacing[1] }]}>
              Optional. Helps the requesting session understand.
            </Text>
            {showsToEndUser && (
              <Text style={[type.meta, { color: theme.textMd, marginTop: spacing[1] }]}>
                {DENY_REASON_SHOWN_TO_END_USER_HINT}
              </Text>
            )}
            <TextInput
              value={reason}
              onChangeText={setReason}
              accessibilityLabel="Reason for denying"
              maxLength={DENY_REASON_MAX_LENGTH}
              placeholder="Reason"
              placeholderTextColor={theme.textLo}
              multiline
              style={[
                type.body,
                {
                  color: theme.textHi,
                  backgroundColor: theme.bg2,
                  borderRadius: radii.md,
                  padding: spacing[4],
                  marginTop: spacing[4],
                  minHeight: 88,
                  textAlignVertical: 'top',
                },
              ]}
            />
            <View style={{ flexDirection: 'row', marginTop: spacing[5], gap: spacing[3] }}>
              <Pressable
                onPress={handleCancel}
                style={{
                  flex: 1,
                  paddingVertical: spacing[4],
                  alignItems: 'center',
                  borderRadius: radii.md,
                  backgroundColor: theme.bg2,
                }}
              >
                <Text style={[type.bodyMd, { color: theme.textHi }]}>Cancel</Text>
              </Pressable>
              <Pressable
                onPress={handleSubmit}
                style={{
                  flex: 1,
                  paddingVertical: spacing[4],
                  alignItems: 'center',
                  borderRadius: radii.md,
                  backgroundColor: theme.deny,
                }}
              >
                <Text style={[type.bodyMd, { color: palette.deny.onBase }]}>Deny</Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </KeyboardAvoidingView>
    </Modal>
  );
}
