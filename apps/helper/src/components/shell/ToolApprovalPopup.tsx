import { useEffect, useState } from 'react';
import type { DeviceContext, PendingApproval, PendingApprovalScriptProposal } from '../../stores/chatStore';
import { useT } from '../../i18n/uiContext';

// Must be <= server-side waitForApproval timeout (300s). Plan approvals use 10-min timeout.
const AUTO_DENY_MS = 5 * 60 * 1000; // 5 minutes
const HIDDEN_INPUT_KEYS = new Set(['deviceId', 'orgId', 'siteId', 'sessionId']);

function filterInput(input: Record<string, unknown>): Record<string, unknown> {
  const filtered: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (!HIDDEN_INPUT_KEYS.has(k)) filtered[k] = v;
  }
  return filtered;
}

function formatIdle(minutes: number): string {
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function formatDeviceIdle(lastSeenAt: string | undefined): string | null {
  if (!lastSeenAt) return null;
  const diffMs = Date.now() - new Date(lastSeenAt).getTime();
  if (diffMs < 60_000) return null;
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function DeviceBadge({ ctx }: { ctx: DeviceContext }) {
  const t = useT();
  const name = ctx.displayName || ctx.hostname;
  const isOnline = ctx.status === 'online';
  const deviceIdleText = !isOnline ? formatDeviceIdle(ctx.lastSeenAt) : null;
  const sessions = ctx.activeSessions ?? [];

  return (
    <div className="helper-approval-device">
      <div className="helper-approval-device-row">
        <span className="helper-approval-device-name">{name}</span>
        <span className="helper-approval-device-sep">&middot;</span>
        <span className={isOnline ? 'helper-approval-device-active' : 'helper-approval-device-idle'}>
          {isOnline
            ? t('deviceInfo.online')
            : [t('deviceInfo.offline'), deviceIdleText].filter(Boolean).join(' ')}
        </span>
      </div>
      {sessions.map((s, i) => {
        const state = s.activityState ?? 'unknown';
        const idleText = state !== 'active' && s.idleMinutes != null && s.idleMinutes > 0
          ? `idle ${formatIdle(s.idleMinutes)}`
          : state;
        return (
          <div key={i} className="helper-approval-device-session">
            <span className="helper-approval-device-user">{s.username}</span>
            {s.sessionType !== 'console' && (
              <span className="helper-approval-device-type">{s.sessionType}</span>
            )}
            <span className={state === 'active' ? 'helper-approval-device-active' : 'helper-approval-device-idle'}>
              {idleText}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * W03 (#5612): the helper's read-only view of an AI script proposal. STRICT
 * hits are listed but cannot be acknowledged here — acknowledging requires
 * scripts:write + MFA, which the helper session does not carry — so the note
 * says to use the web or mobile approval surface for those.
 */
function ScriptProposalSummary({ proposal }: { proposal: PendingApprovalScriptProposal }) {
  const t = useT();
  return (
    <div className="helper-proposal" data-testid="helper-proposal">
      <div className="helper-proposal-head">
        <span className="helper-proposal-risk" data-testid="helper-proposal-risk" data-tier={proposal.riskTier}>
          {proposal.riskTier}
        </span>
        <span className="helper-proposal-summary" data-testid="helper-proposal-summary">{proposal.summary}</span>
      </div>
      <div className="helper-proposal-goal" data-testid="helper-proposal-goal">{proposal.goal}</div>
      {proposal.findings.length > 0 && (
        <ul className="helper-proposal-findings">
          {proposal.findings.map((f, i) => (
            <li key={i} data-testid={`helper-proposal-finding-${i}`}>{f}</li>
          ))}
        </ul>
      )}
      {proposal.strictHits.length > 0 && (
        <div className="helper-proposal-strict">
          <div className="helper-proposal-strict-note" data-testid="helper-proposal-strict-note">
            {t('approval.strictNote')}
          </div>
          <ul>
            {proposal.strictHits.map((hit, i) => (
              <li key={hit} data-testid={`helper-proposal-strict-${i}`}>{hit}</li>
            ))}
          </ul>
        </div>
      )}
      <details className="helper-approval-details" data-testid="helper-proposal-body">
        <summary data-testid="helper-proposal-body-toggle">{t('approval.showScript')}</summary>
        <pre className="helper-approval-input">{proposal.content}</pre>
      </details>
    </div>
  );
}

export function ToolApprovalPopup({
  approval,
  onApprove,
  onDeny,
}: {
  approval: PendingApproval;
  onApprove: () => void;
  onDeny: () => void;
}) {
  const t = useT();
  const [remainingMs, setRemainingMs] = useState(AUTO_DENY_MS);

  useEffect(() => {
    const start = Date.now();
    const interval = setInterval(() => {
      const elapsed = Date.now() - start;
      const remaining = AUTO_DENY_MS - elapsed;
      if (remaining <= 0) {
        clearInterval(interval);
        onDeny();
      } else {
        setRemainingMs(remaining);
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [onDeny]);

  const minutes = Math.floor(remainingMs / 60000);
  const seconds = Math.floor((remainingMs % 60000) / 1000);
  const countdown = `${minutes}:${seconds.toString().padStart(2, '0')}`;

  const visibleInput = filterInput(approval.input);
  const hasVisibleInput = Object.keys(visibleInput).length > 0;

  return (
    <div className="helper-approval-overlay">
      <div className="helper-approval-card">
        <div className="helper-approval-header">
          <span className="helper-approval-icon">&#9888;</span>
          <span className="helper-approval-title">{t('approval.title')}</span>
        </div>
        <div className="helper-approval-body">
          <div className="helper-approval-desc">{approval.description}</div>
          {approval.deviceContext && <DeviceBadge ctx={approval.deviceContext} />}
          {approval.scriptProposal ? (
            // W03 (#5612): a proposal-backed run renders the reviewer's summary,
            // findings and the body — the parameter JSON is a proposal id and a
            // device list, which tells the approver nothing.
            <ScriptProposalSummary proposal={approval.scriptProposal} />
          ) : hasVisibleInput && (
            <details className="helper-approval-details">
              <summary>{t('approval.showParameters')}</summary>
              <pre className="helper-approval-input">
                {JSON.stringify(visibleInput, null, 2)}
              </pre>
            </details>
          )}
        </div>
        <div className="helper-approval-footer">
          <span className="helper-approval-countdown">{t('approval.autoDeny', { countdown })}</span>
          <div className="helper-approval-actions">
            <button onClick={onDeny} className="helper-btn helper-btn-deny">
              {t('approval.deny')}
            </button>
            <button onClick={onApprove} className="helper-btn helper-btn-allow">
              {t('approval.allow')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
