import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Keyboard, Modal, Platform, Pressable, Text, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { logoutAsync } from '../store/authSlice';
import { approverBannerCopy, type ApproverBannerSeverity } from './approverBannerCopy';
import { selectFocusedApproval } from './approvalTakeover';
import { useAppDispatch, useAppSelector } from '../store';
import {
  clearApprovalsError,
  dismissNotice,
  dismissOpening,
  openApproval,
  refreshPending,
  hydrateFromCache,
} from '../store/approvalsSlice';
import {
  addNotificationReceivedListener,
  addNotificationResponseReceivedListener,
  parseApprovalNotification,
  removeNotificationSubscription,
} from '../services/notifications';
import { ApprovalScreen } from '../screens/approvals/ApprovalScreen';
import { ApprovedWash } from '../screens/approvals/components/ApprovedWash';
import { shouldHandleTap } from './pushRouting';
import { noticeText, pushFailedBody } from '../screens/approvals/queueMessages';
import { useApprovalQueueSync } from '../screens/approvals/useApprovalQueueSync';
import { useApprovalTheme, type, spacing, radii } from '../theme';

interface Props {
  children: React.ReactNode;
}

/**
 * AsyncStorage key holding the identifier of the last approval push tap we
 * acted on. Separate from PushTapRouter's ticket key: the two listeners run
 * independently and must not clobber each other's dedupe state.
 */
export const LAST_HANDLED_APPROVAL_RESPONSE_KEY = 'notif:lastHandledApprovalResponseId';

/**
 * Renders ApprovalScreen as a global takeover OVER `children` whenever there is
 * a focused pending approval.
 *
 * Over, not instead of: this used to `return <ApprovalScreen />` and unmount
 * the whole MainNavigator. HomeScreen aborts its SSE stream on unmount, so an
 * `approval_required` event arriving mid-turn tore down the very chat that was
 * waiting on the decision — the server kept running the tool after approval,
 * but the phone was left on "RUNNING …" forever. Keeping the navigator mounted
 * underneath keeps the stream open, exactly like the web chat's inline card.
 */
export function ApprovalGate({ children }: Props) {
  const dispatch = useAppDispatch();
  // #5172: shared with ApprovalScreen so the takeover Modal's visibility and
  // the screen's own "focused" can never drift apart — see approvalTakeover.ts.
  const focused = useAppSelector((s) => selectFocusedApproval(s.approvals));
  // Derived from `focused` itself (not a second store subscription) so the
  // two can never disagree — see the module doc in approvalTakeover.ts.
  const takeoverVisible = !!focused;
  const error = useAppSelector((s) => s.approvals.error);
  const opening = useAppSelector((s) => s.approvals.opening);
  const notice = useAppSelector((s) => s.approvals.notice);
  const pushRegistration = useAppSelector((s) => s.auth.pushRegistration);
  const approverRegistration = useAppSelector((s) => s.auth.approverRegistration);
  const approverReason = useAppSelector((s) => s.auth.approverRegistrationReason);
  const approverAttested = useAppSelector((s) => s.auth.approverRegistrationAttested);

  // Dismissals are per-session and per-kind. These banners describe a standing
  // condition, not a transient event, so without a dismiss the user is stuck
  // with a permanent overlay they cannot act on until their next sign-in.
  const [dismissedPush, setDismissedPush] = useState(false);
  const [dismissedApprover, setDismissedApprover] = useState(false);

  // Keeps `pending` in step with decisions made off this phone (browser, second
  // device, server-side expiry). Without it the queue only ever shrank when
  // THIS phone decided something.
  useApprovalQueueSync();

  // The takeover covers whatever was on screen; a keyboard left up from the
  // chat composer or a ticket form would otherwise sit over the Approve/Deny
  // buttons.
  useEffect(() => {
    if (focused) Keyboard.dismiss();
  }, [focused?.id]);

  /**
   * Identifier of the last approval push tap acted on in this process. expo
   * delivers the response that LAUNCHED the app to the response listener as
   * well, and a JS relaunch (iOS reclaiming memory during the Face ID prompt
   * or the approve round-trip) re-registers this listener and replays that
   * same tap — which re-focused an approval the user had just decided, and
   * showed the takeover a second time. Same guard PushTapRouter uses for
   * ticket pushes.
   */
  const lastHandledTap = useRef<string | null>(null);

  useEffect(() => {
    dispatch(hydrateFromCache());
    dispatch(refreshPending());

    void AsyncStorage.getItem(LAST_HANDLED_APPROVAL_RESPONSE_KEY)
      .then((stored) => {
        // Do not clobber a live tap that landed while storage was being read.
        if (lastHandledTap.current === null) lastHandledTap.current = stored;
      })
      .catch(() => {
        // Storage failure costs at most one redundant takeover.
      });

    const recv = addNotificationReceivedListener((n) => {
      const parsed = parseApprovalNotification(n);
      if (!parsed) return;
      // Reads first and shows afterwards; a failure is a line with "Try again".
      void dispatch(openApproval(parsed.approvalId));
    });
    const tap = addNotificationResponseReceivedListener((r) => {
      const parsed = parseApprovalNotification(r.notification);
      if (!parsed) return;
      const identifier = r.notification.request.identifier;
      if (!shouldHandleTap(identifier, lastHandledTap.current)) return;
      if (identifier) {
        lastHandledTap.current = identifier;
        AsyncStorage.setItem(LAST_HANDLED_APPROVAL_RESPONSE_KEY, identifier).catch(() => {
          // Storage failure costs at most one redundant takeover.
        });
      }
      // Reads first and shows afterwards; a failure is a line with "Try again".
      void dispatch(openApproval(parsed.approvalId));
    });

    return () => {
      removeNotificationSubscription(recv);
      removeNotificationSubscription(tap);
    };
  }, []);

  // With an approval on screen, ApprovalScreen shows these itself.
  const openFailed = !takeoverVisible && opening !== null && opening.phase !== 'loading' ? opening : null;
  const noticeBanner = !takeoverVisible && notice?.shownFor === null ? noticeText(notice) : null;
  const queueMessage = openFailed
    ? openFailed.phase === 'gone'
      ? 'That request is no longer available.'
      : 'Couldn’t load the approval request.'
    : (noticeBanner ?? (takeoverVisible ? null : error));
  useEffect(() => {
    if (queueMessage) AccessibilityInfo.announceForAccessibility(queueMessage);
  }, [queueMessage]);

  // One banner at a time — they share the same absolute slot. Push failure
  // outranks approver failure: an approval that never arrives is worse than one
  // that arrives unsigned.
  const showPush = !queueMessage && pushRegistration === 'failed' && !dismissedPush;
  // #5162 (#1374 W07): 'registered' is not itself sufficient — a device can
  // finish registration and still be capped below critical-tier if its key's
  // basis isn't in the server's L4-trusted set (`approverAttested === false`).
  // failed/deferred outrank it: those mean the device signs NOTHING yet.
  const approverSeverity: ApproverBannerSeverity | null =
    approverRegistration === 'failed'
      ? 'failed'
      : approverRegistration === 'deferred'
        ? 'deferred'
        : approverRegistration === 'registered' && approverAttested === false
          ? 'unattested'
          : null;
  const showApprover =
    !queueMessage && pushRegistration !== 'failed' && approverSeverity !== null && !dismissedApprover;

  // A native Modal, not an absolute-fill View: a sheet the user already had
  // open (Settings, Sessions, a ticket picker — all RN Modals) would sit ABOVE
  // a plain overlay and leave the approval hidden behind an interactive
  // sheet. A Modal presented later always stacks on top. It also gives
  // TalkBack/VoiceOver a real modal boundary and swallows Android hardware
  // Back (`onRequestClose` is a deliberate no-op: an approval is dismissed by
  // deciding it, expiring, or it being decided elsewhere — never by Back).
  return (
    <>
      {children}
      <Modal
        visible={takeoverVisible}
        animationType="none"
        presentationStyle="fullScreen"
        statusBarTranslucent
        onRequestClose={() => undefined}
        testID="approval-takeover"
      >
        <ApprovalScreen />
      </Modal>
      <ApprovedWash />
      {openFailed && queueMessage ? (
        <QueueBanner
          failed
          message={queueMessage}
          onRetry={openFailed.phase === 'failed' ? () => void dispatch(openApproval(openFailed.id)) : undefined}
          onDismiss={() => dispatch(dismissOpening())}
        />
      ) : noticeBanner ? (
        <QueueBanner message={noticeBanner} onDismiss={() => dispatch(dismissNotice())} />
      ) : queueMessage ? (
        <QueueBanner
          failed
          message={queueMessage}
          onRetry={() => void dispatch(refreshPending())}
          onDismiss={() => dispatch(clearApprovalsError())}
        />
      ) : null}
      {!takeoverVisible && showPush ? <PushFailedBanner onDismiss={() => setDismissedPush(true)} /> : null}
      {!takeoverVisible && showApprover && approverSeverity ? (
        <ApproverSetupBanner
          severity={approverSeverity}
          reason={approverReason}
          onDismiss={() => setDismissedApprover(true)}
          onSignOut={() => {
            setDismissedApprover(true);
            void dispatch(logoutAsync({ deliberate: true }));
          }}
        />
      ) : null}
    </>
  );
}

/**
 * Shared shell for the status banners.
 *
 * Anchored to the BOTTOM, above the tab bar. These used to sit at
 * `insets.top`, directly on top of ChatHeader's avatar — the profile button
 * was unreachable for as long as the banner was up, and since nothing could
 * dismiss it, that was the whole session.
 */
function BannerShell({
  borderColor,
  children,
}: {
  borderColor: string;
  children: React.ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const theme = useApprovalTheme('dark');
  return (
    <View
      pointerEvents="box-none"
      style={{
        position: 'absolute',
        bottom: insets.bottom + TAB_BAR_HEIGHT + spacing[2],
        left: spacing[4],
        right: spacing[4],
      }}
    >
      <View
        style={{
          backgroundColor: theme.bg2,
          borderRadius: radii.md,
          paddingVertical: spacing[3],
          paddingHorizontal: spacing[4],
          borderColor,
          borderWidth: 1,
        }}
      >
        {children}
      </View>
    </View>
  );
}

/**
 * Height of the bottom tab bar the banners must clear. React Navigation does
 * not expose this outside a screen (`useBottomTabBarHeight` throws here, since
 * ApprovalGate renders ABOVE the navigator), so it is pinned to the iOS default
 * compact tab bar height. Changing `tabBarStyle.height` in MainNavigator means
 * changing this too.
 */
const TAB_BAR_HEIGHT = 49;

function DismissRow({ onDismiss, label = 'Dismiss' }: { onDismiss: () => void; label?: string }) {
  const theme = useApprovalTheme('dark');
  return (
    <Pressable onPress={onDismiss} hitSlop={8} accessibilityRole="button">
      <Text style={[type.meta, { color: theme.textLo }]}>{label}</Text>
    </Pressable>
  );
}

/** What happened to a request while no approval is on screen: it could not be read, or it has ended. */
function QueueBanner({
  message,
  failed = false,
  onRetry,
  onDismiss,
}: {
  message: string;
  failed?: boolean;
  onRetry?: () => void;
  onDismiss: () => void;
}) {
  const theme = useApprovalTheme('dark');
  return (
    <BannerShell borderColor={failed ? theme.deny : theme.border}>
      <Text style={[type.bodyMd, { color: theme.textHi }]}>{message}</Text>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: spacing[3] }}>
        {onRetry ? (
          <Pressable onPress={onRetry} hitSlop={8} accessibilityRole="button">
            <Text style={[type.meta, { color: theme.brand }]}>Try again</Text>
          </Pressable>
        ) : (
          <View />
        )}
        <DismissRow onDismiss={onDismiss} />
      </View>
    </BannerShell>
  );
}

/**
 * Shown when {@link ensureApproverDevice} could not register this phone's
 * hardware key, or deferred because no login-minted grant was available.
 * Approvals still work — they are just recorded at the lowest assurance level
 * (L1, session tap) instead of being hardware-signed. Without this banner that
 * downgrade is completely invisible to the technician.
 *
 * Copy lives in `approverBannerCopy.ts` so the "this is not about Face ID"
 * distinction is unit-tested rather than re-litigated in JSX.
 */
function ApproverSetupBanner({
  severity,
  reason,
  onDismiss,
  onSignOut,
}: {
  severity: ApproverBannerSeverity;
  reason: string | null;
  onDismiss: () => void;
  onSignOut: () => void;
}) {
  const theme = useApprovalTheme('dark');
  const copy = approverBannerCopy(severity, reason);
  return (
    <BannerShell borderColor={severity === 'failed' ? theme.deny : theme.border}>
      <Text style={[type.bodyMd, { color: theme.textHi }]}>{copy.title}</Text>
      <Text style={[type.meta, { color: theme.textMd, marginTop: spacing[1] }]}>{copy.body}</Text>
      {copy.detail ? (
        <Text style={[type.meta, { color: theme.textLo, marginTop: spacing[2] }]}>
          {copy.detail}
        </Text>
      ) : null}
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginTop: spacing[3],
        }}
      >
        <Pressable onPress={onSignOut} hitSlop={8} accessibilityRole="button">
          <Text style={[type.meta, { color: theme.brand }]}>{copy.actionLabel}</Text>
        </Pressable>
        <DismissRow onDismiss={onDismiss} />
      </View>
    </BannerShell>
  );
}

function PushFailedBanner({ onDismiss }: { onDismiss: () => void }) {
  const theme = useApprovalTheme('dark');
  return (
    <BannerShell borderColor={theme.deny}>
      <Text style={[type.bodyMd, { color: theme.textHi }]}>Push notifications aren’t registered</Text>
      <Text style={[type.meta, { color: theme.textMd, marginTop: spacing[1] }]}>
        {pushFailedBody(Platform.OS)}
      </Text>
      <View style={{ flexDirection: 'row', justifyContent: 'flex-end', marginTop: spacing[3] }}>
        <DismissRow onDismiss={onDismiss} />
      </View>
    </BannerShell>
  );
}
