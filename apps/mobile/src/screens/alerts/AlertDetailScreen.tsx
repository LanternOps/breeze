import { useEffect, useRef, useState } from 'react';
import { Alert, Pressable, ScrollView, Text, View } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';

import type { SystemsStackParamList } from '../../navigation/MainNavigator';
import { useAppDispatch, useAppSelector } from '../../store';
import { acknowledgeAlertAsync, resolveAlertAsync } from '../../store/alertsSlice';
import {
  deviceNeedsRestart,
  getAlert,
  hasQueuedReboot,
  sendDeviceAction,
  type Alert as AlertModel,
} from '../../services/api';
import { markAlertsChanged } from '../systems/alertsRefreshSignal';
import { RefreshNotice } from '../systems/components/RefreshNotice';
import { useFreshRecord } from '../systems/useFreshRecord';
import { getAlertWritePermission } from '../../services/alertWritePermission';
import { deviceActionFailed, deviceActionResult, type ActionResult } from '../devices/deviceActionCopy';
import { rebootPlan, resolveCreatedAt } from './alertActions';
import {
  actionDone,
  actionRefused,
  alertReadFailure,
  alertStatusOf,
  alertStatusWord,
  applyAnswer,
  canAcknowledge,
  canResolve,
  deviceOfAlert,
  handledValue,
  mergeAlert,
  severityWord,
  type ActionOutcome,
  type AlertAction,
} from './alertStatus';
import { ResolveAlertSheet } from './ResolveAlertSheet';
import { relativeTime } from '../../lib/relativeTime';
import {
  useApprovalTheme,
  palette,
  radii,
  spacing,
  type,
} from '../../theme';

/**
 * Relative time reads at a glance, but an absolute timestamp is genuinely
 * useful on a detail screen, so this keeps both rather than picking one (same
 * approach as DeviceDetailScreen's LAST SEEN row).
 */
function formatTimestamp(iso: string): string {
  const rel = relativeTime(iso);
  const abs = new Date(iso).toLocaleString();
  return rel ? `${rel} · ${abs}` : abs;
}

interface Props {
  route: { params: { alert: AlertModel } };
}

function severityColor(sev: AlertModel['severity']): string {
  switch (sev) {
    case 'critical':
    case 'high':
      return palette.deny.base;
    case 'medium':
    case 'low':
      return palette.warning.base;
    default:
      return palette.dark.textLo;
  }
}

function severityOnColor(sev: AlertModel['severity']): string {
  switch (sev) {
    case 'critical':
    case 'high':
      return palette.deny.onBase;
    case 'medium':
    case 'low':
      return palette.warning.onBase;
    default:
      return palette.dark.textHi;
  }
}

function DetailRow({
  label,
  value,
  textHi,
  textLo,
  link,
}: {
  label: string;
  value: string;
  textHi: string;
  textLo: string;
  /** Makes the row open something; `color` marks it as a link. */
  link?: { onPress: () => void; color: string; spoken: string };
}) {
  const body = (
    <>
      <Text style={[type.metaCaps, { color: textLo }]}>{label}</Text>
      <Text style={[type.body, { color: link ? link.color : textHi, marginTop: spacing[1] }]}>
        {link ? `${value} ›` : value}
      </Text>
    </>
  );
  if (!link) return <View style={{ marginTop: spacing[4] }}>{body}</View>;
  return (
    <Pressable
      onPress={link.onPress}
      accessibilityRole="link"
      accessibilityLabel={link.spoken}
      hitSlop={{ top: 8, bottom: 8 }}
      style={({ pressed }) => ({ marginTop: spacing[4], opacity: pressed ? 0.6 : 1 })}
    >
      {body}
    </Pressable>
  );
}

function Pill({ text, spoken, bg, fg }: { text: string; spoken: string; bg: string; fg: string }) {
  return (
    <View
      accessible
      accessibilityLabel={spoken}
      style={{
        backgroundColor: bg,
        paddingHorizontal: spacing[3],
        paddingVertical: spacing[1],
        borderRadius: radii.full,
      }}
    >
      <Text style={[type.metaCaps, { color: fg }]}>{text.toUpperCase()}</Text>
    </View>
  );
}

function PageButton({
  label,
  onPress,
  disabled,
  busy = false,
  bg,
  pressedBg,
  fg,
  border,
  first = false,
}: {
  label: string;
  onPress: () => void;
  disabled: boolean;
  busy?: boolean;
  bg: string;
  pressedBg: string;
  fg: string;
  border?: string;
  first?: boolean;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled, busy }}
      style={({ pressed }) => ({
        marginTop: first ? spacing[8] : spacing[3],
        paddingVertical: spacing[5],
        paddingHorizontal: spacing[3],
        borderRadius: radii.lg,
        borderWidth: border ? 1 : 0,
        borderColor: border,
        backgroundColor: pressed ? pressedBg : bg,
        alignItems: 'center',
        opacity: disabled ? 0.6 : 1,
      })}
    >
      <Text style={[type.bodyMd, { color: fg }]}>{label}</Text>
    </Pressable>
  );
}

type Nav = NativeStackNavigationProp<SystemsStackParamList, 'SystemsAlertDetail'>;

export function AlertDetailScreen({ route }: Props) {
  const theme = useApprovalTheme('dark');
  const dispatch = useAppDispatch();
  const navigation = useNavigation<Nav>();
  const userId = useAppSelector((s) => s.auth.user?.id ?? null);
  // The row this page was opened from: shown at once, and only until the
  // server's own copy lands. Its id is what the page is about.
  const { alert: row } = route.params;
  const { record, reading, failure, refresh, amend } = useFreshRecord(row.id, getAlert, 'alert-detail');
  const alert = mergeAlert(row, record);
  const status = alertStatusOf(alert);
  const problem = alertReadFailure(failure);
  const createdAt = resolveCreatedAt(row, record);

  const [acting, setActing] = useState<AlertAction | null>(null);
  // A ref as well, because a second tap can land before the state is drawn.
  const actingNow = useRef(false);
  // These are keyed to the alert id: navigating to this route again can reuse
  // the mounted screen with a different alert, and an open question or a sent
  // restart for the previous alert must not carry over to it.
  const [resolvingFor, setResolvingFor] = useState<string | null>(null);
  const [rebootSentFor, setRebootSentFor] = useState<{ id: string; state: 'sent' | 'waiting' } | null>(null);
  const [rebooting, setRebooting] = useState(false);
  const rebootingNow = useRef(false);
  // The alert can outlive the restart it asked for, so the button also needs
  // the device to still report a pending restart. Holds the alert's copy that
  // was checked.
  const [restartNeededFor, setRestartNeededFor] = useState<AlertModel | null>(null);
  const rebootSent = rebootSentFor?.id === row.id ? rebootSentFor.state : null;
  const currentAlertId = useRef(row.id);
  currentAlertId.current = row.id;
  // Reboot now is decided on, and aimed at, the fetched copy alone: it has
  // the current status, the source a chat-built alert lacks, and the device
  // the server says the alert belongs to (a chat payload's own deviceId is
  // never used as the target). Until that read lands, or if it fails, the
  // button stays hidden.
  const plan =
    record && restartNeededFor?.id === record.id && restartNeededFor.deviceId === record.deviceId
      ? rebootPlan(record)
      : null;
  const showReboot = plan !== null && !problem?.gone;
  const showAcknowledge = canAcknowledge(status) && !problem?.gone;
  // The route asks for `alerts:write`, which not everybody who may acknowledge
  // has. Keyed to the person, and null until the server has said.
  const permission = useFreshRecord(userId ?? '', getAlertWritePermission, 'alert-permission');
  const mayResolve = permission.record;
  const showResolve = canResolve(status) && !problem?.gone && mayResolve !== false;

  useEffect(() => {
    const target = rebootPlan(record);
    if (!record || !target) return;
    let current = true;
    deviceNeedsRestart(target.deviceId)
      .then((needed) => {
        if (current) setRestartNeededFor(needed ? record : null);
      })
      // Only the Reboot now button depends on this.
      .catch(() => {
        if (current) setRestartNeededFor(null);
      });
    return () => {
      current = false;
    };
  }, [record]);

  /** Returns null when another action is still on its way. */
  async function act(action: AlertAction, send: () => Promise<AlertModel>): Promise<ActionOutcome | null> {
    if (actingNow.current) return null;
    actingNow.current = true;
    setActing(action);
    const { id } = row;
    try {
      const answer = await send();
      amend(id, (shown) => (shown ? applyAnswer(shown, answer) : mergeAlert(row, answer)));
      markAlertsChanged();
      // The answer names nobody; this read does.
      void refresh();
      return actionDone(action);
    } catch (reason) {
      const read = await refresh();
      const outcome = actionRefused(action, read?.id === id ? read : null, reason, userId);
      if (outcome.settled) markAlertsChanged();
      return outcome;
    } finally {
      actingNow.current = false;
      setActing(null);
    }
  }

  async function handleAcknowledge() {
    const outcome = await act('acknowledge', () => dispatch(acknowledgeAlertAsync(row.id)).unwrap());
    if (outcome) Alert.alert(outcome.title, outcome.message);
  }

  async function handleResolve(note: string) {
    const { id } = row;
    const outcome = await act('resolve', () => dispatch(resolveAlertAsync({ alertId: id, note })).unwrap());
    if (!outcome) return;
    // After a failure the sheet stays, with the note that was written.
    if (outcome.settled) setResolvingFor((open) => (open === id ? null : open));
    Alert.alert(outcome.title, outcome.message);
  }

  function openDevice() {
    const device = deviceOfAlert(alert);
    if (device) navigation.navigate('SystemsDeviceDetail', { device });
  }

  async function sendReboot(alertId: string, deviceId: string) {
    if (rebootingNow.current) return;
    rebootingNow.current = true;
    try {
      setRebooting(true);
      // Re-read at the moment of confirmation: the alert may have been
      // resolved, or the screen moved to another alert, since the prompt
      // opened. Send only if the same alert still asks for the same device.
      if (currentAlertId.current !== alertId) return;
      const read = await getAlert(alertId);
      const now = rebootPlan(read);
      if (currentAlertId.current !== alertId) return;
      if (!now || now.deviceId !== deviceId || !(await deviceNeedsRestart(deviceId))) {
        Alert.alert('Not sent', 'This device no longer needs a restart, so nothing was sent.');
        return;
      }
      // The alert stays open after a restart is sent, so reopening it would
      // otherwise offer the same restart again.
      if (await hasQueuedReboot(deviceId)) {
        if (currentAlertId.current === alertId) setRebootSentFor({ id: alertId, state: 'waiting' });
        Alert.alert('Already queued', 'A restart is already waiting for this device, so nothing new was sent.');
        return;
      }
      if (currentAlertId.current !== alertId) return;
      const name = read.deviceName ?? 'this device';
      // Only the sending itself can end without anybody knowing; a read that
      // failed before it sent nothing.
      const result = await sendDeviceAction(deviceId, 'reboot').then(
        (answer): ActionResult => deviceActionResult('reboot', name, answer),
        (reason: unknown) => deviceActionFailed('reboot', name, reason),
      );
      if (result.state === 'sent' || result.state === 'waiting') {
        setRebootSentFor({ id: alertId, state: result.state });
        Alert.alert(
          result.title,
          `${result.message} This alert stays open; acknowledge it once the device is back.`,
        );
      } else {
        Alert.alert(result.title, result.message);
      }
    } catch (err) {
      const msg = (err as { message?: string })?.message || 'Could not send the restart.';
      Alert.alert('Failed', msg);
    } finally {
      rebootingNow.current = false;
      setRebooting(false);
    }
  }

  function handleReboot() {
    if (!plan) return;
    const { deviceId, message } = plan;
    const alertId = row.id;
    Alert.alert('Restart device', message, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Restart now', style: 'destructive', onPress: () => void sendReboot(alertId, deviceId) },
    ]);
  }

  const sevBg = severityColor(alert.severity);
  const sevFg = severityOnColor(alert.severity);

  const text = { textHi: theme.textHi, textLo: theme.textLo };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.bg0 }}
      contentContainerStyle={{
        padding: spacing[6],
        paddingBottom: spacing[10],
      }}
    >
      {problem ? (
        <RefreshNotice
          text={problem.text}
          onRetry={problem.gone ? undefined : () => void refresh()}
          busy={reading}
        />
      ) : null}
      <View
        style={{
          flexDirection: 'row',
          gap: spacing[2],
          flexWrap: 'wrap',
        }}
      >
        <Pill
          text={severityWord(alert.severity)}
          spoken={`Severity: ${severityWord(alert.severity)}`}
          bg={severityColor(alert.severity)}
          fg={severityOnColor(alert.severity)}
        />
        {status ? (
          <Pill
            text={alertStatusWord(status)}
            spoken={`Status: ${alertStatusWord(status)}`}
            bg={status === 'acknowledged' || status === 'resolved' ? palette.approve.base : theme.bg2}
            fg={status === 'acknowledged' || status === 'resolved' ? palette.approve.onBase : theme.textHi}
          />
        ) : null}
      </View>

      <Text
        style={[type.title, { color: theme.textHi, marginTop: spacing[5] }]}
      >
        {alert.title}
      </Text>
      <Text
        style={[type.body, { color: theme.textMd, marginTop: spacing[3] }]}
      >
        {alert.message}
      </Text>

      {alert.category ? <DetailRow label="CATEGORY" value={alert.category} {...text} /> : null}
      {alert.organizationName ? (
        <DetailRow label="ORGANIZATION" value={alert.organizationName} {...text} />
      ) : null}
      {alert.deviceId ? (
        <DetailRow
          label="DEVICE"
          value={alert.deviceName ?? 'Open device'}
          link={{
            onPress: openDevice,
            color: theme.brand,
            spoken: alert.deviceName ? `Device ${alert.deviceName}, open` : 'Open device',
          }}
          {...text}
        />
      ) : alert.deviceName ? (
        <DetailRow label="DEVICE" value={alert.deviceName} {...text} />
      ) : null}
      <DetailRow
        label="CREATED"
        value={createdAt ? formatTimestamp(createdAt) : reading ? 'Loading…' : 'Unavailable'}
        {...text}
      />
      {alert.acknowledgedAt ? (
        <DetailRow
          label="ACKNOWLEDGED"
          value={handledValue(alert.acknowledgedByName, formatTimestamp(alert.acknowledgedAt))}
          {...text}
        />
      ) : null}
      {alert.resolvedAt ? (
        <DetailRow
          label="RESOLVED"
          value={handledValue(alert.resolvedByName, formatTimestamp(alert.resolvedAt))}
          {...text}
        />
      ) : null}
      {alert.dismissedAt ? (
        <DetailRow
          label="DISMISSED"
          value={handledValue(alert.dismissedByName, formatTimestamp(alert.dismissedAt))}
          {...text}
        />
      ) : null}
      {alert.resolutionNote ? (
        <DetailRow label="RESOLUTION NOTE" value={alert.resolutionNote} {...text} />
      ) : null}

      {showAcknowledge ? (
        <PageButton
          first
          label={acting === 'acknowledge' ? 'Acknowledging' : 'Acknowledge'}
          onPress={() => void handleAcknowledge()}
          disabled={acting !== null}
          busy={acting === 'acknowledge'}
          bg={palette.approve.base}
          pressedBg={palette.approve.pressed}
          fg={palette.approve.onBase}
        />
      ) : null}
      {showResolve ? (
        <PageButton
          first={!showAcknowledge}
          label="Resolve"
          onPress={() => setResolvingFor(row.id)}
          disabled={acting !== null || mayResolve !== true}
          busy={mayResolve === null && permission.reading}
          bg="transparent"
          pressedBg={theme.bg2}
          fg={theme.textHi}
          border={theme.border}
        />
      ) : null}
      {showResolve && mayResolve === null && permission.failure ? (
        <View style={{ marginTop: spacing[3] }}>
          <RefreshNotice
            text="Could not check whether you may resolve alerts."
            onRetry={() => void permission.refresh()}
            busy={permission.reading}
          />
        </View>
      ) : null}
      {showReboot ? (
        <PageButton
          first={!showAcknowledge && !showResolve}
          label={rebootSent === 'sent' ? 'Restart sent' : rebootSent ? 'Restart waiting' : rebooting ? 'Sending restart' : 'Reboot now'}
          onPress={handleReboot}
          disabled={rebooting || rebootSent !== null}
          busy={rebooting}
          bg={palette.warning.base}
          pressedBg={palette.warning.base}
          fg={palette.warning.onBase}
        />
      ) : null}

      {showAcknowledge || showReboot ? (
        <Text
          style={[type.body, { color: theme.textLo, marginTop: spacing[3] }]}
        >
          {showReboot
            ? 'Acknowledge only marks this alert as seen. It does not restart the device. Reboot now asks for confirmation, then restarts it.'
            : 'Acknowledge marks this alert as seen. It does not change anything on the device.'}
        </Text>
      ) : null}

      <ResolveAlertSheet
        visible={resolvingFor === row.id && mayResolve === true}
        title={alert.title}
        busy={acting !== null}
        onCancel={() => setResolvingFor(null)}
        onSubmit={(note) => void handleResolve(note)}
      />
    </ScrollView>
  );
}
