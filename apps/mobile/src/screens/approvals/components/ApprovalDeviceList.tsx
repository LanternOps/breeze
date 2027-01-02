import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useApprovalTheme, type, spacing, radii } from '../../../theme';
import type { ApprovalDeviceListData } from '../../../services/approvals';
import { approvalDeviceListView } from '../approvalDeviceListCopy';

interface Props {
  list: ApprovalDeviceListData | null | undefined;
}

/**
 * The devices an assistant software removal is approved for (#14843), as the
 * server named them for this reader. Renders nothing for any other approval.
 */
export function ApprovalDeviceList({ list }: Props) {
  const theme = useApprovalTheme('dark');
  const [expanded, setExpanded] = useState(false);
  const view = approvalDeviceListView(list, expanded);
  if (!view) return null;

  return (
    <View
      testID="approval-device-list"
      style={{
        marginHorizontal: spacing[6],
        marginTop: spacing[5],
        padding: spacing[4],
        borderRadius: radii.md,
        backgroundColor: theme.bg2,
        borderColor: theme.border,
        borderWidth: 1,
      }}
    >
      <Text style={[type.meta, { color: theme.textHi }]}>{view.heading}</Text>
      {view.names !== null ? (
        <Text style={[type.meta, { color: theme.textMd, marginTop: spacing[2] }]} selectable>
          {view.names}
        </Text>
      ) : null}
      {view.toggleLabel ? (
        <Pressable
          onPress={() => setExpanded((open) => !open)}
          hitSlop={12}
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          style={{ marginTop: spacing[2], alignSelf: 'flex-start' }}
        >
          <Text style={[type.meta, { color: theme.brand }]}>{view.toggleLabel}</Text>
        </Pressable>
      ) : null}
      {view.notes.map((note) => (
        <Text key={note} style={[type.meta, { color: theme.textLo, marginTop: spacing[2] }]}>
          {note}
        </Text>
      ))}
    </View>
  );
}
