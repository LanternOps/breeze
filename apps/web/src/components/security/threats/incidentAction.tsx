import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { FindingDetail, FindingRow } from '@breeze/shared';
import '@/lib/i18n';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { findingToIncident } from '@/lib/incidents';
import type { ObjectAction } from '../../shared/list/types';
import { showToast } from '../../shared/Toast';
import { usePromotion } from '../usePromotion';
import { findingBlockReason } from './findingLabels';
import { offeredActions } from './offeredActions';
import { readFinding } from './readFinding';

export interface IncidentActionOptions {
  /** The finding of a key, also of a ticked row whose page is gone. */
  rowOf(key: string): FindingRow | undefined;
  /** An incident was created, or there is one already: the list is read again. */
  onChanged(): void;
}

export interface IncidentAction {
  actions: ObjectAction<FindingRow, string>[];
  /** The open question; the page draws it once. */
  dialog: ReactNode;
  /** The incident of the finding that the viewer may open; null also while `row.hasIncident` says there is one. */
  incidentOf(row: FindingRow): { id: string } | null;
}

/** How long the incident waits for the texts of its finding. */
const TEXTS_TIMEOUT_MS = 10_000;

/** What the source wrote about the finding. Null when it cannot be read: the incident is created without it. */
async function textsOf(row: FindingRow): Promise<FindingDetail | null> {
  try {
    const finding = await readFinding(row.kind, row.id, { orgId: row.orgId, signal: AbortSignal.timeout(TEXTS_TIMEOUT_MS), noRoute: '' });
    return finding === 'gone' ? null : finding;
  } catch (err) {
    console.warn('[threats] the incident is created without the texts of its finding', err);
    return null;
  }
}

const offered = (row: FindingRow) => offeredActions(row).find(({ name }) => name === 'create_incident');

/** "Create incident" on a row of any source: it asks first, and then the row has its incident. */
export function useIncidentAction({ rowOf, onChanged }: IncidentActionOptions): IncidentAction {
  const { t } = useTranslation(['threatIncident', 'threatFilters', 'security']);
  const promotion = usePromotion('finding');

  const askFor = (row: FindingRow) =>
    promotion.ask({
      id: row.key,
      threat: row.title,
      device: row.device && deviceDisplayLabel(row.device.displayName, row.device.hostname),
      input: async () => findingToIncident(row, await textsOf(row)),
      onDone: (incidentId) => {
        // Not an error: what the person asked for is there.
        if (incidentId === null) showToast({ type: 'info', message: findingBlockReason('has_incident', row.source, t) });
        onChanged();
      },
    });

  const create: ObjectAction<FindingRow, string> = {
    id: 'create_incident',
    label: t('threatIncident:create'),
    permission: 'alerts:write',
    surfaces: ['row'],
    visibleFor: (row) => offered(row) !== undefined,
    appliesTo: (row) => {
      const known = promotion.stateOf(row.key);
      if (known?.state === 'sending') return { reason: t('threatIncident:creating') };
      const blocked = known ? 'has_incident' : offered(row)?.blocked;
      return blocked ? { reason: findingBlockReason(blocked, row.source, t) } : true;
    },
    run: async (targets) => {
      const row = targets.mode === 'ids' && targets.ids[0] !== undefined ? rowOf(targets.ids[0]) : undefined;
      if (!row) throw new Error('[threats] "Create incident" was started for a finding that the list does not know');
      askFor(row);
    },
  };

  return {
    actions: [create],
    dialog: promotion.dialog,
    incidentOf: (row) => {
      const known = promotion.stateOf(row.key);
      return row.incident ?? (known?.state === 'created' ? { id: known.incidentId } : null);
    },
  };
}
