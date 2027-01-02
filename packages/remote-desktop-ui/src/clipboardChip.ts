/**
 * What the toolbar's clipboard chip says (spec gotcha C4): which directions
 * the agent's policy allows, whether the agent reported at all, and what last
 * crossed. Without it, "disabled by policy", "older agent" and "one direction
 * off" all look like a broken clipboard.
 */
import type { ClipboardSyncState, ClipboardTransfer, PushFailure } from './clipboardSync';
import { formatViewerString, type PlainStringKey, type ViewerStrings } from './strings/types';

/** How long the chip shows "Copied 2.1 KB from remote" after a transfer. */
export const RECENT_TRANSFER_MS = 4_000;

export interface ClipboardDirectionPolicy {
  hostToViewer: boolean;
  viewerToHost: boolean;
}

export type ClipboardChipInput =
  | { kind: 'hidden' }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'webrtc'; state: ClipboardSyncState }
  | {
      kind: 'vnc';
      /** null: no policy was reported for this session, so the clipboard stays off. */
      policy: ClipboardDirectionPolicy | null;
      lastTransfer: ClipboardTransfer | null;
      remoteItemAvailable: boolean;
      /** The latest server cut was held instead of written locally. */
      remoteHeld?: boolean;
    };

/**
 * A remote clipboard change that was not written locally (#11310): it arrived
 * outside the 2 s after the operator's input, so the toolbar offers it.
 */
export interface HeldBadgeView {
  text: string;
  title: string;
  /** false for content the remote cannot send (a file); the badge still says the remote changed. */
  canPull: boolean;
}

export interface ClipboardChipView {
  visible: boolean;
  tone: 'ok' | 'partial' | 'off' | 'unknown';
  label: string;
  /** Status lines for the chip's menu. */
  lines: string[];
  /** Tooltip: the lines plus any explanation. */
  title: string;
  /** A transfer in the last few seconds, worded for the chip itself. */
  recent: string | null;
  canCopyRemote: boolean;
  canSend: boolean;
  held: HeldBadgeView | null;
}

export function formatBytes(n: number, strings: ViewerStrings): string {
  if (n < 1024) return formatViewerString(strings.sizeBytes, { value: n });
  if (n < 1024 * 1024) return formatViewerString(strings.sizeKilobytes, { value: (n / 1024).toFixed(1) });
  return formatViewerString(strings.sizeMegabytes, { value: (n / (1024 * 1024)).toFixed(1) });
}

const HIDDEN: ClipboardChipView = {
  visible: false, tone: 'off', label: '', lines: [], title: '', recent: null, canCopyRemote: false, canSend: false, held: null,
};

function heldItem(strings: ViewerStrings): HeldBadgeView {
  return { text: strings.clipboardRemoteChanged, title: strings.clipboardHeldTitle, canPull: true };
}

function heldUnsupported(strings: ViewerStrings): HeldBadgeView {
  return { text: strings.clipboardRemoteChanged, title: strings.clipboardHeldUnsupportedTitle, canPull: false };
}

function directionLines(p: ClipboardDirectionPolicy, strings: ViewerStrings): string[] {
  return [
    p.hostToViewer ? strings.clipboardRemoteToLocalOn : strings.clipboardRemoteToLocalOff,
    p.viewerToHost ? strings.clipboardLocalToRemoteOn : strings.clipboardLocalToRemoteOff,
  ];
}

function toneFor(p: ClipboardDirectionPolicy): ClipboardChipView['tone'] {
  if (p.hostToViewer && p.viewerToHost) return 'ok';
  if (p.hostToViewer || p.viewerToHost) return 'partial';
  return 'off';
}

function transferWords(
  t: ClipboardTransfer,
  now: number,
  strings: ViewerStrings,
): { recent: string | null; line: string } {
  const size = formatBytes(t.bytes, strings);
  const fromRemote = t.direction === 'from-remote';
  const last = t.type === 'image'
    ? (fromRemote ? strings.clipboardLastImageFromRemote : strings.clipboardLastImageToRemote)
    : (fromRemote ? strings.clipboardLastTextFromRemote : strings.clipboardLastTextToRemote);
  return {
    recent: now - t.at < RECENT_TRANSFER_MS
      ? formatViewerString(fromRemote ? strings.clipboardCopied : strings.clipboardSent, { size })
      : null,
    line: formatViewerString(last, { size }),
  };
}

function build(
  strings: ViewerStrings,
  tone: ClipboardChipView['tone'],
  lines: string[],
  notes: string[],
  lastTransfer: ClipboardTransfer | null,
  now: number,
  actions: { canCopyRemote: boolean; canSend: boolean },
  held: HeldBadgeView | null = null,
): ClipboardChipView {
  const t = lastTransfer ? transferWords(lastTransfer, now, strings) : null;
  const allLines = t ? [...lines, t.line] : lines;
  return {
    visible: true,
    tone,
    label: tone === 'off' ? strings.clipboardOff : strings.clipboard,
    lines: allLines,
    title: [...notes, ...allLines].join('\n'),
    recent: t?.recent ?? null,
    ...actions,
    held,
  };
}

export function clipboardChipView(input: ClipboardChipInput, now: number, strings: ViewerStrings): ClipboardChipView {
  switch (input.kind) {
    case 'hidden':
      return HIDDEN;
    case 'unavailable':
      return build(strings, 'off', [], [input.reason], null, now, { canCopyRemote: false, canSend: false });
    case 'vnc': {
      if (!input.policy) {
        return build(strings, 'off', [], [
          strings.clipboardVncNoPolicy,
        ], input.lastTransfer, now, { canCopyRemote: false, canSend: false });
      }
      const canCopyRemote = input.policy.hostToViewer && input.remoteItemAvailable;
      return build(strings, toneFor(input.policy), directionLines(input.policy, strings), [strings.clipboardVncTextOnly], input.lastTransfer, now, {
        canCopyRemote,
        canSend: input.policy.viewerToHost,
      }, canCopyRemote && input.remoteHeld ? heldItem(strings) : null);
    }
    case 'webrtc': {
      const { state } = input;
      if (!state.open) {
        return build(strings, 'off', [], [strings.clipboardChannelClosed], state.lastTransfer, now, {
          canCopyRemote: false, canSend: false,
        });
      }
      if (!state.status) {
        return build(strings, 'unknown', [], [
          strings.clipboardOlderAgent,
        ], state.lastTransfer, now, { canCopyRemote: state.remoteItemAvailable, canSend: true }, heldBadge(state, strings));
      }
      return build(strings, toneFor(state.status), directionLines(state.status, strings), [], state.lastTransfer, now, {
        canCopyRemote: state.status.hostToViewer && state.remoteItemAvailable,
        canSend: state.status.viewerToHost,
      }, heldBadge(state, strings));
    }
  }
}

function heldBadge(state: ClipboardSyncState, strings: ViewerStrings): HeldBadgeView | null {
  if (state.remoteHeld === 'item') return state.remoteItemAvailable ? heldItem(strings) : null;
  if (state.remoteHeld === 'unsupported') return heldUnsupported(strings);
  return null;
}

const FAILURE_DETAIL: Record<PushFailure, PlainStringKey> = {
  'too-large': 'clipboardFailureTooLarge',
  'send-failed': 'clipboardFailureSend',
  'no-ack': 'clipboardFailureNotConfirmed',
  closed: 'clipboardFailureClosed',
  disabled: 'clipboardFailureDisabled',
  unreadable: 'clipboardFailureUnreadable',
  refused: 'clipboardFailureRefused',
};

/** Toolbar notice for a paste or send that did not reach the remote. */
export function clipboardFailureMessage(reason: PushFailure, action: 'paste' | 'send', strings: ViewerStrings): string {
  const detail = strings[FAILURE_DETAIL[reason]];
  return formatViewerString(action === 'paste' ? strings.clipboardNotPasted : strings.clipboardNotSent, { detail });
}
