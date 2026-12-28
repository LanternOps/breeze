import { useCallback, useEffect, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';

import { palette, radii, spacing, type } from '../../theme';
import { reportInternalError } from '../../lib/errorReporting';
import { useAppDispatch, useAppSelector } from '../../store';
import { needsAttentionChanged } from '../../store/timeSlice';
import { clearNeedsAttention, readNeedsAttention, type NeedsAttentionRow } from '../../services/timeEntryQueue';
import { parkedEntryCopy } from './parkedEntryCopy';

/**
 * The entries behind the timer bar's "needs attention" notice: what the server
 * refused, with the times and the reason. Nothing here is on the server, so an
 * entry stays until the technician removes it.
 */
export function ParkedEntries() {
  const dispatch = useAppDispatch();
  const count = useAppSelector((state) => state.time.needsAttentionCount);
  const [rows, setRows] = useState<NeedsAttentionRow[]>([]);

  const load = useCallback(async () => {
    const parked = await readNeedsAttention();
    setRows(parked);
    return parked.length;
  }, []);

  // The count moves whenever a drain parks a write or a row is removed below.
  useEffect(() => {
    void load().catch((error: unknown) => reportInternalError(error, 'timesheet-parked-entries'));
  }, [count, load]);

  const remove = useCallback(
    async (id: string) => {
      try {
        await clearNeedsAttention([id]);
        dispatch(needsAttentionChanged(await load()));
      } catch (error: unknown) {
        reportInternalError(error, 'timesheet-parked-entries');
      }
    },
    [dispatch, load]
  );

  if (rows.length === 0) return null;
  return (
    <View style={styles.card}>
      <Text style={styles.title}>Not saved</Text>
      <Text style={styles.hint}>The server refused this time. Log it again in the web app, then remove it here.</Text>
      {rows.map((row) => {
        const copy = parkedEntryCopy(row);
        return (
          <View key={row.write.id} style={styles.row}>
            <Text style={styles.when}>{copy.when}</Text>
            {copy.description !== null ? <Text style={styles.body}>{copy.description}</Text> : null}
            <Text style={styles.reason}>{copy.reason}</Text>
            <Pressable
              onPress={() =>
                Alert.alert('Remove this time?', 'This phone has the only record of it.', [
                  { text: 'Keep', style: 'cancel' },
                  { text: 'Remove', style: 'destructive', onPress: () => void remove(row.write.id) },
                ])
              }
              accessibilityRole="button"
              accessibilityLabel={`Remove ${copy.when}`}
              style={styles.chip}
            >
              <Text style={styles.chipText}>Remove</Text>
            </Pressable>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: palette.dark.bg1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: palette.warning.base,
    padding: spacing['3'],
    marginBottom: spacing['4'],
  },
  title: { ...type.bodyMd, color: palette.warning.base },
  hint: { ...type.meta, color: palette.dark.textMd, marginTop: spacing['1'] },
  row: { marginTop: spacing['3'] },
  when: { ...type.bodyMd, color: palette.dark.textHi },
  body: { ...type.body, color: palette.dark.textMd, marginTop: spacing['1'] },
  reason: { ...type.meta, color: palette.dark.textLo, marginTop: spacing['1'] },
  chip: {
    alignSelf: 'flex-start',
    marginTop: spacing['2'],
    paddingHorizontal: spacing['3'],
    paddingVertical: spacing['2'],
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: palette.dark.border,
  },
  chipText: { ...type.meta, color: palette.dark.textMd },
});
