/**
 * Inline English copy for the devices of an assistant software removal (mobile
 * has no i18n). Wording and threshold follow the web card
 * (apps/web/src/components/approvals/ApprovalDeviceList.tsx).
 */
import type { ApprovalDeviceListData } from '../../services/approvals';

/** How many names the card shows before "and N more". */
const APPROVAL_DEVICE_LIST_CAP = 10;

export interface ApprovalDeviceListView {
  heading: string;
  /** Comma-joined names; null when the reader may see none. */
  names: string | null;
  toggleLabel: 'Show all' | 'Show fewer' | null;
  /** Counts for the devices that are not named. */
  notes: string[];
}

const devicesWord = (n: number) => (n === 1 ? 'device' : 'devices');

/** Null when the row carries no list (not a removal, or an older server). */
export function approvalDeviceListView(
  list: ApprovalDeviceListData | null | undefined,
  expanded: boolean,
): ApprovalDeviceListView | null {
  if (!list) return null;

  const names = list.devices.map((d) => d.displayName?.trim() || d.hostname.trim());
  const overflow = names.length - APPROVAL_DEVICE_LIST_CAP;
  const collapsed = !expanded && overflow > 0;
  const shown = (collapsed ? names.slice(0, APPROVAL_DEVICE_LIST_CAP) : names).join(', ');

  const notes: string[] = [];
  if (list.notViewable > 0) {
    const counted = `${list.notViewable} ${devicesWord(list.notViewable)} you cannot view`;
    notes.push(names.length > 0 ? `and ${counted}` : counted);
  }
  if (list.notFound > 0) {
    const verb = list.notFound === 1 ? 'is' : 'are';
    notes.push(`${list.notFound} ${devicesWord(list.notFound)} ${verb} no longer in this organization`);
  }

  const total = `${list.total} ${devicesWord(list.total)}`;
  return {
    heading: list.orgName ? `${total} in ${list.orgName}:` : `${total}:`,
    names: names.length === 0 ? null : collapsed ? `${shown} and ${overflow} more` : shown,
    toggleLabel: overflow > 0 ? (expanded ? 'Show fewer' : 'Show all') : null,
    notes,
  };
}
