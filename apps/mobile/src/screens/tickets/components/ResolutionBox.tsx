import type { Ref } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { palette, radii, spacing, type } from '../../../theme';

/** The web's words (ticket workbench), so that both apps say the same. */
export const RESOLUTION_NOTE_LABEL = 'Resolution note (visible to requester)';
export const RESOLVE_BUTTON_LABEL = 'Resolve ticket';

/**
 * Opens with one tap on Resolved. Its own button resolves: the requester gets
 * to read the note, so the label says so for as long as somebody types.
 */
export function ResolutionBox({
  note,
  onChange,
  onResolve,
  onCancel,
  busy,
  inputRef,
  autoFocus,
}: {
  note: string;
  onChange: (note: string) => void;
  onResolve: () => void;
  onCancel: () => void;
  busy: boolean;
  inputRef?: Ref<TextInput>;
  autoFocus?: boolean;
}) {
  const blocked = busy || note.trim().length === 0;
  return (
    <View style={styles.box}>
      <Text style={styles.label}>{RESOLUTION_NOTE_LABEL}</Text>
      <TextInput
        ref={inputRef}
        value={note}
        onChangeText={onChange}
        placeholder="What solved it?"
        placeholderTextColor={palette.dark.textLo}
        multiline
        autoFocus={autoFocus}
        style={styles.input}
        accessibilityLabel={RESOLUTION_NOTE_LABEL}
      />
      <View style={styles.row}>
        <Pressable
          onPress={onResolve}
          disabled={blocked}
          accessibilityRole="button"
          accessibilityLabel={RESOLVE_BUTTON_LABEL}
          accessibilityHint={blocked && !busy ? 'Write a resolution note first' : undefined}
          accessibilityState={{ disabled: blocked, busy }}
          style={[styles.resolve, blocked && styles.disabled]}
        >
          <Text style={styles.resolveText}>{busy ? 'Working…' : RESOLVE_BUTTON_LABEL}</Text>
        </Pressable>
        <Pressable
          onPress={onCancel}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel="Cancel resolving"
          accessibilityState={{ disabled: busy }}
          style={[styles.cancel, busy && styles.disabled]}
        >
          <Text style={styles.cancelText}>Cancel</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { marginTop: spacing['3'] },
  label: { ...type.meta, color: palette.dark.textMd },
  input: {
    ...type.body,
    color: palette.dark.textHi,
    backgroundColor: palette.dark.bg1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: palette.dark.border,
    padding: spacing['3'],
    marginTop: spacing['2'],
    minHeight: 88,
    textAlignVertical: 'top',
  },
  // Wraps, so that both buttons stay whole with large system text.
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing['2'], marginTop: spacing['2'] },
  resolve: {
    flexGrow: 1,
    paddingVertical: spacing['3'],
    paddingHorizontal: spacing['4'],
    borderRadius: radii.md,
    backgroundColor: palette.brand.base,
    alignItems: 'center',
  },
  resolveText: { ...type.bodyMd, color: palette.dark.textHi },
  cancel: {
    paddingVertical: spacing['3'],
    paddingHorizontal: spacing['4'],
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: palette.dark.border,
    alignItems: 'center',
  },
  cancelText: { ...type.bodyMd, color: palette.dark.textMd },
  disabled: { opacity: 0.5 },
});
