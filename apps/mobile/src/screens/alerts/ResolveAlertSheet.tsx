import { useEffect, useState } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';

import { useApprovalTheme, palette, radii, spacing, type } from '../../theme';

interface Props {
  visible: boolean;
  /** The alert that is about to be resolved, by its title. */
  title: string;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (note: string) => void;
}

/**
 * The question before an alert is resolved, with the web dialog's words. The
 * sheet stays open, note and all, until the server has answered.
 */
export function ResolveAlertSheet({ visible, title, busy, onCancel, onSubmit }: Props) {
  const theme = useApprovalTheme('dark');
  const [note, setNote] = useState('');

  useEffect(() => {
    if (!visible) setNote('');
  }, [visible]);

  const cancel = () => {
    if (!busy) onCancel();
  };
  const button = {
    flex: 1,
    paddingVertical: spacing[4],
    alignItems: 'center',
    borderRadius: radii.md,
    opacity: busy ? 0.5 : 1,
  } as const;

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={cancel}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={{ flex: 1 }}>
        <View style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.55)' }}>
          <Pressable
            // A tap beside the sheet must not throw a written note away.
            onPress={note.trim() ? undefined : cancel}
            accessible={false}
            style={{ flex: 1 }}
          />
          <ScrollView
            accessibilityViewIsModal
            keyboardShouldPersistTaps="handled"
            style={{
              flexGrow: 0,
              maxHeight: '85%',
              backgroundColor: theme.bg1,
              borderTopLeftRadius: radii.xl,
              borderTopRightRadius: radii.xl,
            }}
            contentContainerStyle={{ padding: spacing[6], paddingBottom: spacing[10] }}
          >
            <Text accessibilityRole="header" style={[type.title, { color: theme.textHi }]}>
              Resolve this alert?
            </Text>
            <Text style={[type.bodyMd, { color: theme.textHi, marginTop: spacing[2] }]}>{title}</Text>
            <Text style={[type.meta, { color: theme.textMd, marginTop: spacing[1] }]}>
              A resolved alert can't be opened again. A note stays with it.
            </Text>
            <TextInput
              testID="alert-resolve-note"
              accessibilityLabel="Resolution note (optional)"
              value={note}
              onChangeText={setNote}
              placeholder="Resolution note (optional)"
              placeholderTextColor={theme.textLo}
              editable={!busy}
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
                onPress={cancel}
                disabled={busy}
                accessibilityRole="button"
                style={{ ...button, backgroundColor: theme.bg2 }}
              >
                <Text style={[type.bodyMd, { color: theme.textHi }]}>Cancel</Text>
              </Pressable>
              <Pressable
                testID="alert-resolve-submit"
                onPress={() => onSubmit(note)}
                disabled={busy}
                accessibilityRole="button"
                accessibilityState={{ disabled: busy, busy }}
                style={{ ...button, backgroundColor: palette.approve.base }}
              >
                <Text style={[type.bodyMd, { color: palette.approve.onBase }]}>
                  {busy ? 'Resolving' : 'Resolve'}
                </Text>
              </Pressable>
            </View>
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
