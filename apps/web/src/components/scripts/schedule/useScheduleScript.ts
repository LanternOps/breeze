import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { getOrgScope, orgScopeKey } from '@/hooks/useOrgScope';
import { dropFlowPrefill, flowPrefillPath, putFlowPrefill } from '@/lib/flowPrefill';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { useAuthStore } from '@/stores/auth';
import { useFlowsGate } from '@/stores/featuresStore';
import { useMayChooseRunContext } from '../../common/RunContext';
import { readDeviceOwner } from './scheduleOwner';
import {
  ownerOf, prefillFor, scheduleBlock,
  type NameTexts, type ScheduleBlock, type ScheduleRequest, type ScheduleScript, type ScheduleTarget,
} from './scheduleRules';

export type { ScheduleBlock, ScheduleRequest, ScheduleScript, ScheduleTarget } from './scheduleRules';

export interface ScheduleOptions {
  /** What the list wants back when the person returns to it (`readListSelection`). */
  listSelection?: unknown;
  /** Gets the key once the choice is stored, before the page is left. */
  keepKey?: (key: string) => void;
  /**
   * True while the dialog that was pressed is open and still shows this choice.
   * Required: a host that left it out would open the editor after Cancel. Asked
   * after the organization was read: when false, nothing is stored or opened. It
   * also lets a press in the next dialog through while the read of this one waits.
   */
  isCurrent: () => boolean;
}

export interface UseScheduleScript {
  /** False: draw no button. Flows are off, or that or the permissions are not known yet. */
  available: boolean;
  /** Why the button is off. The identity of the dialog is judged on the press, and said in `message`. */
  blockFor(script: ScheduleScript, target: ScheduleTarget): ScheduleBlock | null;
  /** Stores the choice and opens the flow editor. False when the page was not left. */
  schedule(request: ScheduleRequest, opts: ScheduleOptions): Promise<boolean>;
  /** From the press until the page is left or it is clear that it is not. */
  busy: boolean;
  /**
   * While busy: that the organization of the devices is read. After it: why the
   * last press did not leave the page; that stays until the next press.
   */
  message: string | null;
}

/** The address of this page, without the key of an earlier choice that a list keeps in it. */
function ownAddress(): string {
  const { pathname, search, hash } = window.location;
  const parts = hash.replace(/^#/, '').split('&').filter((part) => part && !part.startsWith('from=@'));
  return `${pathname}${search}${parts.length > 0 ? `#${parts.join('&')}` : ''}`;
}

/** The key of the header's organization, or null while it is not resolved. */
function headerKey(): string | null {
  const scope = getOrgScope();
  return scope.ready ? orgScopeKey(scope) : null;
}

/**
 * A press has stored its choice and the page is on its way out. One for the whole
 * page: a dialog that was closed and opened again, or another one, must not store
 * a second choice. `navigateTo` always settles, also when the person stays.
 */
let leavingPage = false;

/** **Schedule…** of a run dialog: whether it can be pressed, and the hand-off to the flow editor (#15666). */
export function useScheduleScript(): UseScheduleScript {
  const { t } = useTranslation('scriptSchedule');
  const flows = useFlowsGate();
  const { permissions, can } = usePermissions();
  const mayChooseIdentity = useMayChooseRunContext();
  const userId = useAuthStore((s) => s.user?.id);
  // As the flow editor does for a new flow: not known is not allowed.
  const managesPartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) === true;
  // Every route of a flow asks for read, also the ones that save.
  const mayWrite = can('automations', 'read') && can('automations', 'write');
  // Without the list nobody can say that the permission is missing.
  const available = flows.loaded && flows.enabled && (permissions !== undefined || mayWrite);

  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  /** The press that counts. Another one takes its place only when its dialog is closed. */
  const press = useRef<{ isCurrent: () => boolean } | null>(null);
  useEffect(() => () => { press.current = null; }, []);

  const blockFor = (script: ScheduleScript, target: ScheduleTarget, runAs?: ScheduleRequest['runAs']) =>
    scheduleBlock(script, target, { mayWrite, managesPartnerWide, mayChooseIdentity }, runAs);
  // For the time after the read: the person and their rights can be others by then.
  const latest = useRef({ available, blockFor, userId });
  latest.current = { available, blockFor, userId };

  const stay = (reason: string): false => {
    setMessage(reason);
    return false;
  };

  /** The request with every organization filled in, or as it was when the read failed; null when the press no longer counts. */
  const withOwner = async (request: ScheduleRequest, mine: { isCurrent: () => boolean }): Promise<ScheduleRequest | null> => {
    if (request.target.type !== 'devices' || request.target.devices.length === 0 || ownerOf(request.target) !== 'unknown') return request;
    const asked = { userId, header: headerKey() };
    setMessage(t('checking'));
    const read = await readDeviceOwner(request.target.devices);
    if (press.current !== mine) return null;
    setMessage(null);
    const header = headerKey();
    const moved = asked.header !== null && header !== null && asked.header !== header;
    if (!mine.isCurrent()) return null;
    if (moved || latest.current.userId !== asked.userId || !latest.current.available) {
      // The dialog is still open, so the press does not end without a word.
      stay(t('checkFailed'));
      return null;
    }
    if (read.status === 'several' || read.status === 'unavailable') {
      stay(read.status === 'several' ? t('block.several_owners') : t('block.devices_unavailable'));
      return null;
    }
    return read.status === 'ok' ? { ...request, target: { type: 'devices', devices: read.devices } } : request;
  };

  const handOff = async (asked: ScheduleRequest, opts: ScheduleOptions, mine: { isCurrent: () => boolean }): Promise<boolean> => {
    const before = blockFor(asked.script, asked.target, asked.runAs);
    if (before) return stay(t(/* i18n-dynamic */ `block.${before}`));

    const request = await withOwner(asked, mine);
    if (!request) return false;
    const block = latest.current.blockFor(request.script, request.target, request.runAs);
    if (block) return stay(t(/* i18n-dynamic */ `block.${block}`));
    const owner = ownerOf(request.target);
    // Never the organization of the header in its place.
    if (typeof owner === 'string') return stay(t('checkFailed'));

    // Another dialog was faster while this one read.
    if (leavingPage) return false;
    let key: string;
    try {
      key = putFlowPrefill(
        prefillFor(request, owner, { t: t as unknown as NameTexts, from: ownAddress() }),
        { userId: userId ?? '', listSelection: opts.listSelection },
      );
    } catch (err) {
      console.warn('[useScheduleScript] the choice was not stored', err);
      return stay(t('storeFailed'));
    }
    try {
      opts.keepKey?.(key);
    } catch (err) {
      // Only the way back is poorer for it.
      console.warn('[useScheduleScript] the list did not keep the key', err);
    }
    leavingPage = true;
    try {
      if (await navigateTo(flowPrefillPath(key)) !== 'stayed') return true;
    } finally {
      leavingPage = false;
    }
    // The page holds unsaved work and the person chose to stay.
    dropFlowPrefill(key);
    return false;
  };

  const schedule = async (request: ScheduleRequest, opts: ScheduleOptions): Promise<boolean> => {
    if (!available || leavingPage || press.current?.isCurrent()) return false;
    const mine = { isCurrent: opts.isCurrent };
    press.current = mine;
    setBusy(true);
    setMessage(null);
    try {
      return await handOff(request, opts, mine);
    } finally {
      if (press.current === mine) {
        press.current = null;
        setBusy(false);
      }
    }
  };

  return { available, blockFor, schedule, busy, message };
}
