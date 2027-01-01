import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Pressable, Text, View } from 'react-native';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withTiming,
  withSequence,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ScrollView } from 'react-native-gesture-handler';

import { useAppDispatch, useAppSelector } from '../../store';
import {
  approve,
  deferFocused,
  deny,
  dismissNotice,
  dismissOpening,
  focusNext,
  focusPrev,
  openApproval,
  reportSuspicious,
  showWaiting,
  swapSettled,
} from '../../store/approvalsSlice';
import { selectFocusedApproval, selectQueuePosition } from '../../navigation/approvalTakeover';
import { useApprovalTheme, type, spacing } from '../../theme';
import { duration, ease, haptic } from '../../lib/motion';
import { track } from '../../lib/analytics';

import {
  APPROVAL_TOAST_OWNER,
  decisionErrorToast,
  decisionToastFor,
  isDecisionToastVisible,
  shouldShowEmptyApprovalState,
} from './approvalDecidedTransition';
import { ApprovalExpiry } from './components/ApprovalExpiry';
import { ApprovalNoticeLine } from './components/ApprovalNoticeLine';
import {
  deviceListUnder,
  focusAnnouncement,
  noticeText,
  openingLine,
  organizationLine,
  settledDecisionMessage,
} from './queueMessages';
import { RequesterAvatar } from './components/RequesterAvatar';
import { RequesterRow } from './components/RequesterRow';
import { ActionHeadline } from './components/ActionHeadline';
import { DetailsCollapse } from './components/DetailsCollapse';
import { UacInterceptDetails } from './components/UacInterceptDetails';
import { ScriptProposalDetails } from './components/ScriptProposalDetails';
import { OperatorPlanDetails } from './components/OperatorPlanDetails';
import { ApprovalDeviceList } from './components/ApprovalDeviceList';
import { isOperatorPlanReadable } from './operatorPlanCopy';
import { isOperatorPlanApproval, isTicketReplyApproval } from '../../services/approvals';
import { TicketReplyDetails } from './components/TicketReplyDetails';
import { canApproveTicketReply, type TicketReplyDetailDto } from './ticketReplyCopy';
import { RiskBand } from './components/RiskBand';
import { CustomerTenantBadge } from './components/CustomerTenantBadge';
import { ApprovalButtons, SWAP_PAUSE_MS } from './components/ApprovalButtons';
import { resolveApprovalFlowType, extractProposalId } from './approvalFlow';
import { approveOutcomeToast, getApprovalCopy } from './approvalCopy';
import { decisionTarget, type CapturedRequestId } from './decisionTarget';
import { SuspiciousReportSheet } from './components/SuspiciousReportSheet';
import { ToastOutlet, useToast } from '../../components/toast/ToastHost';
import { CriticalReauthField } from './components/CriticalReauthField';
import {
  buildReauthFactor,
  needsReauthEntry,
  offersCodeEntry,
  reauthErrorMessage,
  requiresCriticalReauth,
  secondFactorErrorMessage,
  secondFactorRefusalMessage,
  type ReauthMode,
} from './criticalReauth';
import { createCodeUsableReader } from '../../services/authenticatorCodeUsable';

export function ApprovalScreen() {
  const insets = useSafeAreaInsets();
  const theme = useApprovalTheme('dark');
  const dispatch = useAppDispatch();

  // #5172: shared with ApprovalGate so the takeover Modal's visibility and
  // this screen's content branch can never drift apart — see approvalTakeover.ts.
  const focused = useAppSelector((s) => selectFocusedApproval(s.approvals));
  // #6212: "2 of 5" pager, shown only when more than one approval is pending
  // so the single-pending takeover is unchanged. Primitive selectors keep it
  // from re-rendering on unrelated store updates.
  const queueIndex = useAppSelector((s) => selectQueuePosition(s.approvals)?.index ?? 0);
  const queueTotal = useAppSelector((s) => selectQueuePosition(s.approvals)?.total ?? 0);
  const inFlight = useAppSelector((s) =>
    focused ? (s.approvals.decisionInFlight[focused.id] ?? null) : null
  );

  const confirming = useAppSelector((s) => focused !== undefined && s.approvals.confirming === focused.id);
  const deciding = confirming || inFlight !== null;
  // Another request took the page without the person asking: see `swap` in the slice.
  const swap = useAppSelector((s) => s.approvals.swap);
  useEffect(() => {
    if (swap === null) return;
    const id = setTimeout(() => dispatch(swapSettled(swap)), SWAP_PAUSE_MS);
    return () => clearTimeout(id);
  }, [swap]);

  // What happened to a request that is not (or no longer) the one on screen.
  const notice = useAppSelector((s) => s.approvals.notice);
  const opening = useAppSelector((s) => s.approvals.opening);
  const openingWaits = useAppSelector((s) =>
    s.approvals.pending.some((a) => a.id === s.approvals.opening?.id && a.status === 'pending')
  );

  const enter = useSharedValue(0);
  const denyShake = useSharedValue(0);

  // Scoped by approval id: ApprovalGate keeps this ONE instance mounted while
  // focus rolls from request A to request B, and `approve.fulfilled` moves
  // focus in the same tick the "Approved · …" toast is posted — so without the
  // scoping, A's success toast is still on screen over B's Approve/Deny
  // buttons. The success/deny confirmations are therefore deliberately dropped
  // once focus rolls onto a DIFFERENT pending request (the notice line on its
  // page names the decided one instead). When focus instead
  // rolls to NOTHING (A was the last pending row), the toast is exactly what
  // rescues the takeover from flashing "No pending approvals" before it — see
  // `isDecisionToastVisible` (#5172). Errors are scoped the same way: "Try
  // again." over another request would ask for a press on that one.
  //
  // The toast itself lives in the app-wide host (#5368); `current` is read back
  // here because this screen's empty-state branch waits on the confirmation it
  // just posted. The host owns expiry, so the JS backstop that used to sit here
  // (against an exit animation whose callback never fires) now covers every
  // screen — see TOAST_BACKSTOP_MS.
  const { current: toast, show: showToast, dismiss: dismissToast } = useToast();
  const [reportSheetOpen, setReportSheetOpen] = useState(false);
  const [reportBusy, setReportBusy] = useState(false);
  const scrollRef = useRef<ScrollView>(null);
  // W03 (#5612): STRICT patterns the approver has ticked on a script_proposal's
  // checklist, threaded into the approve POST body. ScriptProposalDetails
  // reports its own reset (to []) whenever the focused proposal changes, so
  // this doesn't need its own focus-tracking effect.
  const [acknowledgedPatterns, setAcknowledgedPatterns] = useState<string[]>([]);
  // W07: the loaded text of a focused AI reply card; Approve stays off until
  // the readable text is on screen. TicketReplyDetails resets it to null on
  // every focus change.
  const [ticketReplyDetail, setTicketReplyDetail] = useState<TicketReplyDetailDto | null>(null);
  const [proposalApproveBlocked, setProposalApproveBlocked] = useState<'acknowledge' | 'permission' | null>(null);
  // #4052: critical-tier re-auth. Held only in component state for the one
  // approve it is typed for: cleared the moment Approve is pressed and
  // whenever focus moves to another request, never persisted or logged.
  const [reauthMode, setReauthMode] = useState<ReauthMode>('password');
  const [reauthSecret, setReauthSecret] = useState('');
  // The request the server answered with MFA_REQUIRED: its approve now takes
  // an authenticator code, which stands in for the session's second factor.
  const [secondFactorFor, setSecondFactorFor] = useState<string | null>(null);
  // Whether the server takes an authenticator code from this account, read
  // from the signed-in profile at the first second-factor refusal. Only a
  // definite answer is kept; an unread profile is asked again next time.
  const codeUsableReaderRef = useRef(createCodeUsableReader());
  const authenticatorCodeUsable = () => codeUsableReaderRef.current();
  const focusedId = focused?.id ?? null;
  useEffect(() => {
    setReauthSecret('');
  }, [focusedId]);

  // When does the user "see" the approval? When ApprovalScreen mounts onto a
  // focused approval — that's the takeover moment. We stamp it per approval
  // id so the seconds_to_decide reading on approve/deny is keyed to the
  // takeover mount, not to a re-render.
  const focusedAtRef = useRef<{ id: string; ts: number } | null>(null);
  useEffect(() => {
    if (!focused) {
      focusedAtRef.current = null;
      return;
    }
    if (focusedAtRef.current?.id !== focused.id) {
      focusedAtRef.current = { id: focused.id, ts: Date.now() };
      // Approval is now visible to the user. risk_tier is the only
      // property — we deliberately exclude actionLabel/arguments/host.
      track('approval_received', { risk_tier: focused.riskTier });
    }
  }, [focused]);

  function secondsToDecide(approvalId: string): number | undefined {
    const stamp = focusedAtRef.current;
    if (!stamp || stamp.id !== approvalId) return undefined;
    return Math.round((Date.now() - stamp.ts) / 1000);
  }

  // Data lifecycle lives in ApprovalGate; this mount owns the arrival haptic.
  useEffect(() => {
    haptic.arrive();
  }, []);

  // Another request under the same buttons has to look like one: it enters as
  // the first did, from its top, and a screen reader hears its title.
  const headline = focused ? getApprovalCopy(focused).headline : null;
  const noticeLine = notice && focusedId !== null && notice.shownFor === focusedId ? noticeText(notice) : null;
  const shownIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (focusedId === null) return;
    enter.value = 0;
    enter.value = withTiming(1, { duration: duration.enter, easing: ease });
    scrollRef.current?.scrollTo({ y: 0, animated: false });
    // Opened for the request before; a confirm would report this one.
    setReportSheetOpen(false);
  }, [focusedId]);
  useEffect(() => {
    if (focusedId === null || headline === null) return;
    const changed = shownIdRef.current !== null && shownIdRef.current !== focusedId;
    shownIdRef.current = focusedId;
    if (changed || noticeLine) AccessibilityInfo.announceForAccessibility(focusAnnouncement(headline, noticeLine));
  }, [focusedId, noticeLine]);

  const line = openingLine(opening, openingWaits);
  const lineText = focusedId === null ? null : (line?.text ?? null);
  useEffect(() => {
    if (lineText) AccessibilityInfo.announceForAccessibility(lineText);
  }, [lineText]);

  const enterStyle = useAnimatedStyle(() => ({
    opacity: enter.value,
    transform: [{ translateY: (1 - enter.value) * 24 }],
  }));

  const shakeStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: denyShake.value }],
  }));

  function handleApprove(id: CapturedRequestId) {
    // Consent is bound to the request the user saw at press time. If focus
    // swapped during the biometric prompt, abort instead of approving a
    // different action. See PR #696 Critical #3 / decisionTarget.ts.
    const target = decisionTarget(id, focused);
    if (!target) {
      showToast({ owner: APPROVAL_TOAST_OWNER, kind: 'error', text: 'This request changed before you confirmed — review it again.' });
      return;
    }
    // #4052: a critical approve carries the re-auth typed for THIS request.
    // Taken into a local and cleared from state right away — one attempt per
    // entry, so a rejected password is retyped rather than silently resent.
    const codeRequested = secondFactorFor === target.id;
    const wantsReauth = needsReauthEntry(target.riskTier, codeRequested);
    const reauth = wantsReauth
      ? buildReauthFactor(codeRequested ? 'totp' : reauthMode, reauthSecret)
      : undefined;
    setReauthSecret('');
    if (wantsReauth && !reauth) {
      const missing = codeRequested ? 'MFA_REQUIRED' : 'REAUTH_REQUIRED';
      showToast(decisionErrorToast(target.id, reauthErrorMessage(missing)!));
      return;
    }
    const approvalSnap = target;
    const decideSeconds = secondsToDecide(approvalSnap.id);
    // Recomputed from the captured snapshot (not the outer `flowType`) so the
    // decision matches exactly what the user consented to at press time.
    const isScriptProposal = resolveApprovalFlowType(approvalSnap) === 'script_proposal';
    const acks = isScriptProposal && acknowledgedPatterns.length > 0 ? acknowledgedPatterns : undefined;
    dispatch(
      approve(
        acks || reauth
          ? {
              id: approvalSnap.id,
              ...(acks ? { acknowledgedPatterns: acks } : {}),
              // A getter, not the value — see ApproveArg.takeReauth.
              ...(reauth ? { takeReauth: () => reauth } : {}),
            }
          : approvalSnap.id
      )
    )
      .unwrap()
      .then((decided) => {
        track('approval_decided', {
          decision: 'approve',
          risk_tier: approvalSnap.riskTier,
          is_recursive: approvalSnap.isRecursive,
          seconds_to_decide: decideSeconds,
        });
        // Read from the returned row: an approve the server refused comes
        // back `denied` and must not be confirmed as approved.
        const outcome = approveOutcomeToast(decided, approvalSnap.actionLabel);
        // Like the green flash (ApprovedWash): only once the server has confirmed it.
        if (outcome.kind === 'success') haptic.approve();
        showToast({ owner: APPROVAL_TOAST_OWNER, sourceId: approvalSnap.id, kind: outcome.kind, text: outcome.text });
      })
      .catch(async (err: Error) => {
        if (err.message === 'MFA_REQUIRED' && !codeRequested) {
          // Code entry only for an account the server takes a code from;
          // otherwise say how to get a second factor.
          const usable = await authenticatorCodeUsable();
          if (offersCodeEntry(usable)) setSecondFactorFor(approvalSnap.id);
          showToast(decisionErrorToast(approvalSnap.id, secondFactorRefusalMessage(usable)));
          return;
        }
        const secondFactor = codeRequested || err.message === 'MFA_REQUIRED';
        showToast(decisionErrorToast(approvalSnap.id, messageForDecisionError(err.message, 'Approve', secondFactor)));
      });
  }

  function handleDeny(id: CapturedRequestId, reason?: string) {
    const target = decisionTarget(id, focused);
    if (!target) {
      showToast({ owner: APPROVAL_TOAST_OWNER, kind: 'error', text: 'This request changed before you confirmed — review it again.' });
      return;
    }
    denyShake.value = withSequence(
      withTiming(-4, { duration: 40 }),
      withTiming(4, { duration: 40 }),
      withTiming(0, { duration: 40 })
    );
    haptic.deny();
    const approvalSnap = target;
    const decideSeconds = secondsToDecide(approvalSnap.id);
    dispatch(deny({ id: approvalSnap.id, reason }))
      .unwrap()
      .then(() => {
        track('approval_decided', {
          decision: 'deny',
          risk_tier: approvalSnap.riskTier,
          is_recursive: approvalSnap.isRecursive,
          seconds_to_decide: decideSeconds,
        });
        showToast({ owner: APPROVAL_TOAST_OWNER, sourceId: approvalSnap.id, kind: 'error', text: 'Denied · logged' });
      })
      .catch((err: Error) => {
        showToast(decisionErrorToast(approvalSnap.id, messageForDecisionError(err.message, 'Deny')));
      });
  }

  function messageForDecisionError(code: string, verb: 'Approve' | 'Deny', secondFactor = false): string {
    const settled = settledDecisionMessage(code);
    if (settled) return settled;
    const reauthMessage = secondFactor ? secondFactorErrorMessage(code) : reauthErrorMessage(code);
    if (reauthMessage) return reauthMessage;
    return `${verb} failed. Try again.`;
  }

  function handleReportConfirm() {
    if (!focused || reportBusy) return;
    setReportBusy(true);
    haptic.deny();
    const reportedId = focused.id;
    dispatch(reportSuspicious(reportedId))
      .unwrap()
      .then(() => {
        track('approval_reported_suspicious');
        setReportSheetOpen(false);
        setReportBusy(false);
        showToast({ owner: APPROVAL_TOAST_OWNER, sourceId: reportedId, kind: 'success', text: 'Reported. Session revoked.' });
      })
      .catch(() => {
        setReportBusy(false);
        showToast(decisionErrorToast(reportedId, "Couldn't revoke. Try again."));
      });
  }

  // `decisionToastFor` first drops anything this screen did not post — the
  // host is app-wide and the navigator keeps running underneath the takeover,
  // so background toasts arrive here too (#5368). Of what remains, a toast
  // bound to a request that is no longer on screen is stale; one with no
  // approval id (report outcome, focus-swap guard) is screen-global.
  // Computed before the `!focused` branch below (#5172): the decision that
  // just cleared `focused` is exactly what queues this toast, so the toast's
  // liveness has to be known before deciding what "no focused row" renders.
  const toastVisible = isDecisionToastVisible(decisionToastFor(toast), focused?.id);

  // A confirmation whose row is no longer focused used to be merely un-rendered
  // by this screen's own <Toast>. The host is shared, so it has to be taken
  // DOWN instead — otherwise the dropped confirmation would ride along and
  // paint over whatever surface comes next.
  useEffect(() => {
    if (toast !== null && toast.owner === APPROVAL_TOAST_OWNER && !toastVisible) {
      dismissToast(toast.id);
    }
  }, [toast, toastVisible, dismissToast]);

  if (!focused) {
    if (shouldShowEmptyApprovalState({ focused: false, decisionToastPending: toastVisible })) {
      return (
        <View style={{ flex: 1, backgroundColor: theme.bg0, paddingTop: insets.top + spacing[10], paddingHorizontal: spacing[6] }}>
          <Text style={[type.title, { color: theme.textHi }]}>No pending approvals</Text>
          <Text style={[type.body, { color: theme.textMd, marginTop: spacing[2] }]}>
            You're all caught up.
          </Text>
        </View>
      );
    }
    // A decision (approve/deny/report) was just confirmed on the last
    // pending row and its outcome toast is still owed. Hold on a neutral
    // background instead of flashing "No pending approvals" while the
    // takeover Modal's native dismiss transition is still in flight (#5172)
    // — the toast clears this itself via `onHidden`, at which point
    // `shouldShowEmptyApprovalState` above takes the branch that renders
    // the genuine empty state (or ApprovalGate has finished dismissing the
    // Modal and this has already stopped being visible to the user).
    return (
      <View style={{ flex: 1, backgroundColor: theme.bg0 }}>
        {/* ApprovalGate presents this screen in an RN Modal, which paints
            above the app-wide toast host, so the takeover mounts its own
            outlet (topmost outlet wins — see toastState.topOutletId). */}
        {toastVisible ? <ToastOutlet /> : null}
      </View>
    );
  }

  // Server-issued: the API derives this from the requesting OAuth client +
  // target user (see apps/api/src/services/approvalRecursion.ts). Gates the
  // 5s hold-to-confirm self-approval UX.
  const isRecursive = focused.isRecursive;

  // Flow-type-aware copy + details (#1154). uac_intercept (PAM elevation) gets
  // an "Allow {exe} to run as admin" headline + a structured detail card; every
  // other flow keeps the existing actionLabel + generic JSON details.
  const flowType = resolveApprovalFlowType(focused);
  const copy = getApprovalCopy(focused);
  const orgName = organizationLine(focused);
  const codeOnly = secondFactorFor === focused.id;
  const needsReauth = needsReauthEntry(focused.riskTier, codeOnly);
  const effectiveReauthMode: ReauthMode = codeOnly ? 'totp' : reauthMode;

  return (
    <View style={{ flex: 1, backgroundColor: theme.bg0 }}>
      <Animated.View style={[{ flex: 1 }, enterStyle, shakeStyle]}>
        <View
          style={{
            paddingTop: insets.top + spacing[3],
            paddingHorizontal: spacing[6],
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <ApprovalExpiry key={focused.id} createdAt={focused.createdAt} expiresAt={focused.expiresAt}>
            <RequesterAvatar clientLabel={focused.requestingClientLabel} />
          </ApprovalExpiry>
          <Pressable
            onPress={() => setReportSheetOpen(true)}
            hitSlop={12}
            accessibilityRole="button"
            accessibilityLabel="Report this approval as suspicious"
            accessibilityHint="Flags this request as malicious and revokes the requesting app's access"
          >
            <Text style={[type.meta, { color: theme.textMd }]}>Report</Text>
          </Pressable>
        </View>

        {/* Scrolls by itself: with very large text it must not push the request away. */}
        {noticeLine || line ? (
          <ScrollView style={{ flexGrow: 0, flexShrink: 0, maxHeight: '30%' }}>
            {noticeLine ? (
              <ApprovalNoticeLine testID="approval-notice" text={noticeLine} onDismiss={() => dispatch(dismissNotice())} />
            ) : null}
            {line && opening ? (
              <ApprovalNoticeLine
                testID="approval-opening"
                text={line.text}
                actionLabel={line.action === 'show' ? 'Show it' : 'Try again'}
                onAction={
                  line.action === null || deciding
                    ? undefined
                    : () => void dispatch(line.action === 'show' ? showWaiting(opening.id) : openApproval(opening.id))
                }
                onDismiss={opening.phase === 'loading' && line.action === null ? undefined : () => dispatch(dismissOpening())}
              />
            ) : null}
          </ScrollView>
        ) : null}

        {queueTotal > 1 ? (
          <View
            testID="approval-queue-nav"
            style={{
              paddingHorizontal: spacing[6],
              paddingTop: spacing[3],
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <Pressable
              onPress={() => dispatch(focusPrev())}
              disabled={deciding}
              hitSlop={12}
              accessibilityRole="button"
              accessibilityLabel="Previous approval"
            >
              <Text style={[type.meta, { color: theme.textMd }]}>‹ Prev</Text>
            </Pressable>
            <View style={{ alignItems: 'center' }}>
              <Text
                style={[type.meta, { color: theme.textHi }]}
                accessibilityLabel={`Approval ${queueIndex} of ${queueTotal}`}
              >
                {queueIndex} of {queueTotal}
              </Text>
              <Pressable
                onPress={() => dispatch(deferFocused())}
                disabled={deciding}
                hitSlop={12}
                accessibilityRole="button"
                accessibilityLabel="Decide this approval later"
                accessibilityHint="Sets this request aside and shows the next one without deciding it"
              >
                <Text style={[type.meta, { color: theme.brand }]}>Later</Text>
              </Pressable>
            </View>
            <Pressable
              onPress={() => dispatch(focusNext())}
              disabled={deciding}
              hitSlop={12}
              accessibilityRole="button"
              accessibilityLabel="Next approval"
            >
              <Text style={[type.meta, { color: theme.textMd }]}>Next ›</Text>
            </Pressable>
          </View>
        ) : null}

        <ScrollView
          ref={scrollRef}
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingBottom: spacing[16] }}
          keyboardShouldPersistTaps="handled"
        >
          <RequesterRow
            clientLabel={focused.requestingClientLabel}
            orgName={orgName}
            machineLabel={focused.requestingMachineLabel}
            createdAt={focused.createdAt}
          />
          <ActionHeadline action={copy.headline} />
          {focused.customerTenant ? (
            <CustomerTenantBadge tenant={focused.customerTenant} />
          ) : null}
          <RiskBand tier={focused.riskTier} summary={focused.riskSummary} />
          {/* #14843: the summary only counts a removal's devices. Keyed so
              "Show all" does not carry over to the next request. */}
          <ApprovalDeviceList key={focused.id} list={deviceListUnder(focused.targetDeviceList, orgName)} />
          {needsReauth ? (
            <CriticalReauthField
              mode={effectiveReauthMode}
              codeOnly={codeOnly}
              value={reauthSecret}
              onChangeMode={setReauthMode}
              onChangeValue={setReauthSecret}
              editable={inFlight === null}
            />
          ) : null}
          {flowType === 'uac_intercept' ? (
            <UacInterceptDetails args={focused.actionArguments} />
          ) : flowType === 'script_proposal' ? (
            <ScriptProposalDetails
              proposalId={extractProposalId(focused.actionArguments)!}
              onAcknowledgementsChange={setAcknowledgedPatterns}
              onApproveBlockedChange={setProposalApproveBlocked}
            />
          ) : isOperatorPlanApproval(focused) ? (
            <OperatorPlanDetails args={focused.actionArguments} />
          ) : isTicketReplyApproval(focused) ? (
            <TicketReplyDetails approvalId={focused.id} onDetailChange={setTicketReplyDetail} />
          ) : (
            <DetailsCollapse toolName={focused.actionToolName} args={focused.actionArguments} />
          )}
        </ScrollView>

        <View style={{ paddingBottom: insets.bottom + spacing[5] }}>
          <ApprovalButtons
            key={focused.id}
            requestId={focused.id}
            isRecursive={isRecursive}
            inFlight={inFlight}
            settling={swap !== null}
            approveLabel={copy.approveLabel}
            holdLabel={copy.holdLabel}
            denyShownToEndUser={flowType === 'uac_intercept'}
            onApprove={handleApprove}
            onDeny={handleDeny}
            approveDisabled={
              (flowType === 'script_proposal' && proposalApproveBlocked !== null) ||
              (isOperatorPlanApproval(focused) && !isOperatorPlanReadable(focused.actionArguments)) ||
              (isTicketReplyApproval(focused) && !canApproveTicketReply(ticketReplyDetail)) ||
              (needsReauth && !buildReauthFactor(effectiveReauthMode, reauthSecret))
            }
          />
        </View>
      </Animated.View>

      <SuspiciousReportSheet
        visible={reportSheetOpen}
        busy={reportBusy}
        onCancel={() => {
          if (reportBusy) return;
          setReportSheetOpen(false);
        }}
        onConfirm={handleReportConfirm}
      />

      {toastVisible ? <ToastOutlet /> : null}
    </View>
  );
}
