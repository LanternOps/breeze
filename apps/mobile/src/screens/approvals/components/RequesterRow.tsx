import { Text, View } from 'react-native';
import { useApprovalTheme, type, spacing } from '../../../theme';
import { serverNowMs } from '../../../services/serverClock';
import { requestedAtLabel } from '../approvalTime';
import { requesterSpokenLabel } from '../queueMessages';

interface Props {
  clientLabel: string;
  /** The organization the request concerns. Without a name nothing stands in its place. */
  orgName?: string | null;
  machineLabel: string | null;
  createdAt: string;
}

export function RequesterRow({ clientLabel, orgName = null, machineLabel, createdAt }: Props) {
  const theme = useApprovalTheme('dark');
  const requestedAt = requestedAtLabel(createdAt, serverNowMs().ms);

  return (
    <View
      accessible
      accessibilityLabel={requesterSpokenLabel(clientLabel, orgName, machineLabel, requestedAt)}
      style={{ paddingHorizontal: spacing[6], paddingTop: spacing[4] }}
    >
      <Text style={[type.metaCaps, { color: theme.textLo, marginBottom: spacing[2] }]}>
        REQUESTING
      </Text>
      <Text style={[type.bodyMd, { color: theme.textHi }]}>{clientLabel}</Text>
      {orgName ? (
        <Text testID="approval-org" style={[type.bodyMd, { color: theme.textHi, marginTop: spacing[1] }]}>
          {orgName}
        </Text>
      ) : null}
      <Text style={[type.meta, { color: theme.textMd, marginTop: spacing[1] }]}>
        {[machineLabel, requestedAt].filter(Boolean).join(' · ')}
      </Text>
    </View>
  );
}
