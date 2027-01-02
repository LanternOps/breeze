import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Layers3,
  Loader2,
  Plus,
  Save,
  X,
} from 'lucide-react';
import { Dialog } from '../shared/Dialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { fetchWithAuth } from '../../stores/auth';
import { useScrollToError } from '../../lib/scrollToError';
import { ActionError, runAction } from '../../lib/runAction';
import { showToast } from '../shared/Toast';
import { isAbsoluteRebuildPath } from '../../lib/rebuildPaths';
import { randomUuid } from '../../lib/randomUuid';
import DRPlanGroupCard, {
  DEFAULT_REBUILD_OUTPUT_DIR,
  DEFAULT_REBUILD_WAIT_TIMEOUT_MINUTES,
  REBUILD_WAIT_TIMEOUT_MAX,
  REBUILD_OUTPUT_DIR_MAX_LENGTH,
  REBUILD_WAIT_TIMEOUT_MIN,
  lacksRecoverySource,
  normalizeDRStepType,
  type DRGroupForm,
} from './DRPlanGroupCard';
import { gotNoAnswer, isAnswerLost, suppressLostAnswerToast } from './drAnswer';
import { dependenciesToClear, inRunOrder, laterDependency, writeOrder, type StoredOrder } from './drPlanOrder';
import { useTranslation } from 'react-i18next';
import { ErrorState, loadErrorFromStatus, loadErrorFromThrown, StateRegion, type LoadError } from '../shared/states';
import '../../lib/i18n';

type DRPlanDetails = {
  id: string;
  name: string;
  description: string | null;
  status: string;
  rpoTargetMinutes: number | null;
  rtoTargetMinutes: number | null;
  groups?: Array<{
    id: string;
    name: string;
    sequence: number;
    dependsOnGroupId: string | null;
    devices: string[];
    estimatedDurationMinutes: number | null;
    restoreConfig?: Record<string, unknown> | null;
    rebuildHostWithheld?: boolean;
  }>;
};

type LoadedGroup = NonNullable<DRPlanDetails['groups']>[number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Reads a persisted `restoreConfig` into the editable step fields. Unknown
 *  command types fall back to '' so the operator has to pick one on save. */
function stepFieldsFromRestoreConfig(
  restoreConfig: unknown
): Pick<DRGroupForm, 'stepType' | 'rebuildHostDeviceId' | 'outputDir' | 'waitTimeoutMinutes' | 'restorePayload'> {
  const config = isRecord(restoreConfig) ? restoreConfig : {};
  // Plans saved by an earlier editor hold upper-case step types (#11856).
  const stepType = normalizeDRStepType(config.commandType) ?? '';
  return {
    stepType,
    rebuildHostDeviceId:
      typeof config.rebuildHostDeviceId === 'string' && config.rebuildHostDeviceId ? config.rebuildHostDeviceId : null,
    // The stored default is the "unset" sentinel (dispatch maps it to the
    // host's per-OS default, W06d); show it as blank so the placeholder can.
    outputDir:
      typeof config.outputDir === 'string' && config.outputDir && config.outputDir !== DEFAULT_REBUILD_OUTPUT_DIR
        ? config.outputDir
        : '',
    waitTimeoutMinutes:
      typeof config.waitTimeoutMinutes === 'number' && Number.isFinite(config.waitTimeoutMinutes)
        ? `${config.waitTimeoutMinutes}`
        : `${DEFAULT_REBUILD_WAIT_TIMEOUT_MINUTES}`,
    restorePayload: isRecord(config.payload) ? config.payload : undefined,
  };
}

/** Serialises the step fields into the `restoreConfig` the API validates
 *  (`drBareMetalRebuildConfigSchema` for the rebuild step; `{ commandType,
 *  payload? }` for device-command steps). Caller guarantees `stepType` is set. */
function restoreConfigFromGroup(group: DRGroupForm): Record<string, unknown> {
  if (group.stepType === 'BARE_METAL_REBUILD') {
    const waitTimeoutMinutes = Number(group.waitTimeoutMinutes);
    return {
      commandType: 'BARE_METAL_REBUILD',
      snapshotSelection: 'latest_restorable',
      ...(group.rebuildHostDeviceId ? { rebuildHostDeviceId: group.rebuildHostDeviceId } : {}),
      outputDir: group.outputDir.trim() || DEFAULT_REBUILD_OUTPUT_DIR,
      waitTimeoutMinutes: Number.isFinite(waitTimeoutMinutes) && group.waitTimeoutMinutes.trim()
        ? waitTimeoutMinutes
        : DEFAULT_REBUILD_WAIT_TIMEOUT_MINUTES,
    };
  }
  return {
    commandType: group.stepType,
    ...(group.restorePayload ? { payload: group.restorePayload } : {}),
  };
}

function loadedGroupToForm(group: LoadedGroup): DRGroupForm {
  const step = stepFieldsFromRestoreConfig(group.restoreConfig);
  return {
    localId: group.id,
    id: group.id,
    name: group.name,
    deviceIds: Array.isArray(group.devices) ? group.devices : [],
    estimatedDurationMinutes:
      typeof group.estimatedDurationMinutes === 'number' ? `${group.estimatedDurationMinutes}` : '',
    dependsOnGroupKey: group.dependsOnGroupId,
    sequence: group.sequence,
    rebuildHostWithheld: group.rebuildHostWithheld === true && step.stepType === 'BARE_METAL_REBUILD',
    ...step,
  };
}

/** The fields of a group as the API stores them. */
function groupFields(group: DRGroupForm, sequence: number | undefined, dependsOnGroupId: string | null) {
  return {
    name: group.name.trim(),
    sequence,
    dependsOnGroupId,
    devices: group.deviceIds,
    estimatedDurationMinutes: numberOrNull(group.estimatedDurationMinutes),
    restoreConfig: restoreConfigFromGroup(group),
  };
}

type GroupFields = ReturnType<typeof groupFields>;

function changedFields(fields: GroupFields, stored: DRGroupForm | undefined): Partial<GroupFields> {
  if (!stored) return fields;
  const before = groupFields(stored, stored.sequence, stored.dependsOnGroupKey);
  return Object.fromEntries(
    Object.entries(fields).filter(([key, value]) =>
      JSON.stringify(value) !== JSON.stringify(before[key as keyof GroupFields]))
  );
}

/**
 * The order number of each group. While the stored groups keep their order (new
 * ones may follow them), they keep their numbers, so none of them counts as
 * changed. Otherwise the groups are numbered from 0.
 */
function groupSequences(groups: DRGroupForm[], stored: DRGroupForm[]): { numbers: number[]; renumbered: boolean } {
  const positions = groups.map((group) => stored.findIndex((entry) => entry.localId === group.localId));
  const renumbered = positions.some((position, index) =>
    position !== -1
    && (stored[position]!.sequence === undefined
      || (index > 0 && (positions[index - 1] === -1 || positions[index - 1]! > position))));
  if (renumbered) return { numbers: groups.map((_group, index) => index), renumbered };
  let last = -1;
  const numbers = positions.map((position) => {
    last = position === -1 ? last + 1 : stored[position]!.sequence!;
    return last;
  });
  return { numbers, renumbered };
}

/** A stored rebuild host that this user is not shown and has not replaced. */
function keepsHiddenHost(group: DRGroupForm): boolean {
  return group.rebuildHostWithheld === true && group.stepType === 'BARE_METAL_REBUILD' && !group.rebuildHostDeviceId;
}

type PlanStatus = 'draft' | 'active' | 'archived';

/** Reads the plan as it is stored, with its groups in the order they run. Throws a `LoadError`, or what went wrong. */
async function readStoredPlan(planId: string): Promise<{ plan: DRPlanDetails; groups: DRGroupForm[] }> {
  const response = await fetchWithAuth(`/dr/plans/${planId}`);
  if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
  const payload = await response.json();
  const plan = (payload?.data ?? payload) as DRPlanDetails;
  // Without its groups the form would offer to save the plan without them.
  if (!isRecord(plan) || !Array.isArray(plan.groups)) throw new Error('Plan read returned no groups');
  return { plan, groups: inRunOrder(plan.groups.map(loadedGroupToForm)) };
}

/** What was sent to make a group, to know it again when the answer was lost. */
type SentGroup = { name: string; devices: string };
const sentGroup = (group: DRGroupForm): SentGroup => ({
  name: group.name.trim(),
  devices: [...new Set(group.deviceIds.map((id) => id.toLowerCase()))].sort().join(),
});

/**
 * After a write without an answer: the groups the form knows, as they are stored
 * now, and the ids of groups it sent that were made all the same. A group that
 * somebody else has added is in neither, so that this save leaves it alone.
 */
function matchStoredGroups(
  read: DRGroupForm[],
  form: DRGroupForm[],
  known: DRGroupForm[],
  sent: ReadonlyMap<string, SentGroup>,
): { stored: DRGroupForm[]; madeIds: Map<string, string> } {
  const keys = new Map([...known, ...form].flatMap((group) => (group.id ? [[group.id, group.localId] as const] : [])));
  const madeIds = new Map<string, string>();
  for (const group of form) {
    const was = group.id ? undefined : sent.get(group.localId);
    if (!was) continue;
    const made = read.find((entry) => !keys.has(entry.id!)
      && sentGroup(entry).name === was.name && sentGroup(entry).devices === was.devices);
    if (!made) continue;
    keys.set(made.id!, group.localId);
    madeIds.set(group.localId, made.id!);
  }
  return {
    stored: read.flatMap((group) => (keys.has(group.id!) ? [{ ...group, localId: keys.get(group.id!)! }] : [])),
    madeIds,
  };
}

type DRPlanEditorProps = {
  open: boolean;
  planId: string | null;
  onClose: () => void;
  onSaved: () => void;
  /**
   * #6382: saving changes to a plan is a plan write followed by one write per
   * group, so a group that the server rejects leaves earlier writes committed.
   * The editor stays open on the error, but the caller's list is already stale —
   * this asks it to refetch, without closing or remounting the editor. A new plan
   * is one request and never partial.
   */
  onPartialSave?: () => void;
};

/** What the form was filled for when no plan is being edited. */
const NEW_PLAN = 'new';

/** An emptied field is sent as null, which clears it; an omitted one would keep the old value. */
function textOrNull(value: string): string | null {
  return value.trim() || null;
}

function numberOrNull(value: string): number | null {
  return value.trim() ? Number(value) : null;
}

function createLocalId() {
  return randomUuid();
}

function createEmptyGroup(): DRGroupForm {
  return {
    localId: createLocalId(),
    name: '',
    deviceIds: [],
    estimatedDurationMinutes: '',
    dependsOnGroupKey: null,
    stepType: '',
    rebuildHostDeviceId: null,
    outputDir: '',
    waitTimeoutMinutes: `${DEFAULT_REBUILD_WAIT_TIMEOUT_MINUTES}`,
  };
}

type FormValues = { name: string; description: string; rpo: string; rto: string; status: PlanStatus; groups: DRGroupForm[] };

/** All that can be entered, to compare with what the form was filled with. A group is told by its place: a new one has a new id each time. */
function enteredValues({ groups, ...fields }: FormValues): string {
  const place = (localId: string | null) => groups.findIndex((group) => group.localId === localId);
  return JSON.stringify([fields, groups.map((group) => ({
    ...group, localId: null, dependsOnGroupKey: group.dependsOnGroupKey && place(group.dependsOnGroupKey),
  }))]);
}

export default function DRPlanEditor({
  open,
  planId,
  onClose,
  onSaved,
  onPartialSave,
}: DRPlanEditorProps) {
  const { t } = useTranslation('backup');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [rpoTargetMinutes, setRpoTargetMinutes] = useState('60');
  const [rtoTargetMinutes, setRtoTargetMinutes] = useState('240');
  /** The status as it is stored: only a change of it is sent. */
  const [storedStatus, setStoredStatus] = useState<string>();
  const [status, setStatus] = useState<PlanStatus>('draft');
  /** Whether the status was chosen here since it was last read or saved. */
  const statusChosen = useRef(false);
  // A write got no answer, so what is stored is not known until it is read again.
  const storedUnknown = useRef(false);
  const sentGroups = useRef(new Map<string, SentGroup>());
  /** A plan made in this form whose groups are still to be saved: the next save goes on with it. */
  const [madePlanId, setMadePlanId] = useState<string | null>(null);
  const [groups, setGroups] = useState<DRGroupForm[]>([createEmptyGroup()]);
  const [groupReadiness, setGroupReadiness] = useState<Record<string, boolean>>({});
  const [originalGroups, setOriginalGroups] = useState<DRGroupForm[]>([]);
  // Which plan the form holds. The form and Save exist only while it is the plan
  // being edited, so one plan's values are never shown or saved under another.
  const [formFor, setFormFor] = useState<string | null>(null);
  const [opened, setOpened] = useState('');
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  // A fresh object per failure, so useScrollToError re-scrolls when the same
  // message repeats (#6494), and only after the banner has rendered (#12860).
  const [error, setError] = useState<{ message: string; field?: 'name' }>();
  const errorRef = useScrollToError<HTMLDivElement>(error);
  const nameInputRef = useRef<HTMLInputElement>(null);

  // Runs after useScrollToError's effect, which focuses the banner.
  useEffect(() => {
    if (error?.field === 'name') nameInputRef.current?.focus({ preventScroll: true });
  }, [error]);

  const savedPlanId = planId ?? madePlanId;
  const isEdit = !!savedPlanId;

  const formTarget = planId ?? NEW_PLAN;
  const formReady = open && formFor === formTarget;

  useEffect(() => {
    setFormFor(null);
    setLoadError(null);
    setError(undefined);
    setMadePlanId(null);
    statusChosen.current = false;
    storedUnknown.current = false;
    sentGroups.current.clear();
    if (!open) return;
    let cancelled = false;

    if (!planId) {
      setName('');
      setDescription('');
      setStatus('draft');
      setRpoTargetMinutes('60');
      setRtoTargetMinutes('240');
      const first = [createEmptyGroup()];
      setGroups(first);
      setOriginalGroups([]);
      setOpened(enteredValues({ name: '', description: '', rpo: '60', rto: '240', status: 'draft', groups: first }));
      setFormFor(NEW_PLAN);
      return;
    }

    const load = async () => {
      try {
        const { plan, groups: nextGroups } = await readStoredPlan(planId);
        if (cancelled) return;
        const start: FormValues = {
          name: plan.name ?? '',
          description: plan.description ?? '',
          rpo: plan.rpoTargetMinutes ? `${plan.rpoTargetMinutes}` : '',
          rto: plan.rtoTargetMinutes ? `${plan.rtoTargetMinutes}` : '',
          status: (plan.status as PlanStatus) ?? 'draft',
          groups: nextGroups.length > 0 ? nextGroups : [createEmptyGroup()],
        };
        setName(start.name);
        setDescription(start.description);
        setStoredStatus(plan.status);
        setStatus(start.status);
        setRpoTargetMinutes(start.rpo);
        setRtoTargetMinutes(start.rto);
        setGroups(start.groups);
        setOpened(enteredValues(start));
        setOriginalGroups(nextGroups);
        setFormFor(planId);
      } catch (err) {
        if (!cancelled) setLoadError(loadErrorFromThrown(err));
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [open, planId, loadAttempt]);

  const selectedDeviceCount = useMemo(
    () => new Set(groups.flatMap((group) => group.deviceIds)).size,
    [groups]
  );

  const updateGroup = (localId: string, updater: (group: DRGroupForm) => DRGroupForm) => {
    setGroups((prev) => prev.map((group) => (group.localId === localId ? updater(group) : group)));
  };

  // A group that depended on the removed one is left without a dependency.
  const removeGroup = (localId: string) => {
    setGroups((prev) =>
      prev.length === 1
        ? [createEmptyGroup()]
        : prev
            .filter((item) => item.localId !== localId)
            .map((item) => (item.dependsOnGroupKey === localId ? { ...item, dependsOnGroupKey: null } : item))
    );
  };

  const moveGroup = (index: number, direction: -1 | 1) => {
    setGroups((prev) => {
      const nextIndex = index + direction;
      if (nextIndex < 0 || nextIndex >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(nextIndex, 0, moved);
      return next.map((group, currentIndex) => {
        const priorIds = new Set(next.slice(0, currentIndex).map((item) => item.localId));
        if (priorIds.has(group.dependsOnGroupKey ?? '')) return group;
        // One that was wrong before the move stays, and the card goes on saying so.
        if (laterDependency(prev, prev.indexOf(group))) return group;
        return { ...group, dependsOnGroupKey: null };
      });
    });
  };

  const handleSave = useCallback(async () => {
    const fail = (message: string, field?: 'name') => setError({ message, field });

    setError(undefined);

    if (!name.trim()) {
      fail('Plan name is required.', 'name');
      return;
    }
    if (groups.length === 0) {
      fail('Add at least one recovery group.');
      return;
    }
    if (groups.some((group) => !group.name.trim())) {
      fail('Each recovery group needs a name.');
      return;
    }
    if (groups.some((group) => group.deviceIds.length === 0)) {
      fail('Each recovery group must include at least one device.');
      return;
    }
    if (groups.some((group) => !group.stepType)) {
      fail(t('dRPlanEditor.chooseAStepTypeForEachGroup'));
      return;
    }
    // #11822: such a step is refused at every start. A stored one that this
    // save does not change stays savable, so the plan can still be renamed or archived.
    const withoutSource = groups.find((group) => {
      if (!lacksRecoverySource(group)) return false;
      const stored = originalGroups.find((entry) => entry.localId === group.localId);
      return !stored || stored.stepType !== group.stepType;
    });
    if (withoutSource) {
      fail(t('dRPlanEditor.groupHasNoRecoverySource', { group: withoutSource.name.trim() }));
      return;
    }
    if (
      groups.some((group) => {
        if (group.stepType !== 'BARE_METAL_REBUILD') return false;
        const minutes = Number(group.waitTimeoutMinutes);
        return (
          !group.waitTimeoutMinutes.trim() ||
          !Number.isInteger(minutes) ||
          minutes < REBUILD_WAIT_TIMEOUT_MIN ||
          minutes > REBUILD_WAIT_TIMEOUT_MAX
        );
      })
    ) {
      fail(
        t('dRPlanEditor.rebuildWaitTimeoutOutOfRange', {
          min: REBUILD_WAIT_TIMEOUT_MIN,
          max: REBUILD_WAIT_TIMEOUT_MAX,
        })
      );
      return;
    }
    // #6382: the API rejects a non-absolute (or over-long) rebuild output dir
    // with a 400 — but only on the GROUP write, which runs after the plan write
    // has already been committed. Mirroring the server's rule here means the
    // save is refused before anything is written, instead of half-applied.
    // Keep in sync with `drBareMetalRebuildConfigSchema` in
    // apps/api/src/services/drBareMetalRebuildStep.ts: POSIX `/…` or a Windows
    // drive-absolute `X:\…` (W06d), never UNC.
    if (
      groups.some((group) => {
        if (group.stepType !== 'BARE_METAL_REBUILD') return false;
        const outputDir = group.outputDir.trim() || DEFAULT_REBUILD_OUTPUT_DIR;
        return !isAbsoluteRebuildPath(outputDir) || outputDir.length > REBUILD_OUTPUT_DIR_MAX_LENGTH;
      })
    ) {
      fail(
        t('dRPlanEditor.rebuildOutputDirMustBeAbsolute', { max: REBUILD_OUTPUT_DIR_MAX_LENGTH })
      );
      return;
    }
    const waiting = groups.findIndex((_group, index) => laterDependency(groups, index));
    if (waiting !== -1) {
      fail(t('dRPlanEditor.dependencyRunsLater', {
        group: groups[waiting]!.name.trim(),
        dependency: laterDependency(groups, waiting)!.name.trim(),
      }));
      return;
    }
    if (groups.some((group) => groupReadiness[group.localId] !== true)) {
      fail('Device choices are not ready. Retry or finish loading devices before saving.');
      return;
    }

    const planBody = {
      name: name.trim(),
      description: textOrNull(description),
      rpoTargetMinutes: numberOrNull(rpoTargetMinutes),
      rtoTargetMinutes: numberOrNull(rtoTargetMinutes),
    };
    const friendly = (code: string) =>
      (code === 'group_dependency_runs_later' ? t('dRPlanEditor.dependencyRefused') : undefined);

    // A new plan and its groups are one request and one transaction: a refusal
    // leaves nothing behind, so saving the same form after one makes the one plan.
    if (!savedPlanId) {
      try {
        setSaving(true);
        const made = await runAction<{ id: string; groups?: unknown }>({
          request: () =>
            fetchWithAuth('/dr/plans', {
              method: 'POST',
              body: JSON.stringify({
                ...planBody,
                groups: groups.map((group, index) => {
                  // No group has an id yet, so the predecessor is named by its position.
                  const { dependsOnGroupId: _none, ...fields } = groupFields(group, index, null);
                  const dependsOnIndex = groups.findIndex((item) => item.localId === group.dependsOnGroupKey);
                  return { ...fields, dependsOnIndex: dependsOnIndex >= 0 ? dependsOnIndex : null };
                }),
              }),
            }),
          errorFallback: 'Failed to create plan',
          suppressErrorToast: suppressLostAnswerToast,
          friendly,
          parseSuccess: (payload) => {
            const row = isRecord(payload) && isRecord(payload.data) ? payload.data : payload;
            if (!isRecord(row) || typeof row.id !== 'string') throw new Error('plan without an id');
            return { id: row.id, groups: row.groups };
          },
        });
        // An older server makes the plan and drops the groups it was sent.
        if (!Array.isArray(made.groups) || made.groups.length !== groups.length) {
          for (const group of groups) sentGroups.current.set(group.localId, sentGroup(group));
          storedUnknown.current = true;
          setStoredStatus('draft');
          setOriginalGroups([]);
          setMadePlanId(made.id);
          fail(t('dRPlanEditor.groupsNotSaved'));
          onPartialSave?.();
          return;
        }
        showToast({ type: 'success', message: 'Recovery plan created.' });
        onSaved();
      } catch (err) {
        if (gotNoAnswer(err)) {
          fail(t('dRPlanEditor.createUnanswered'));
          onPartialSave?.();
        } else {
          fail(err instanceof Error ? err.message : 'Failed to create plan');
        }
      } finally {
        setSaving(false);
      }
      return;
    }

    // What the save compares with. It follows every write, so that a save that
    // stops halfway is followed by one that sends only what is still missing.
    let form = groups;
    let known = originalGroups;
    let statusThere = storedStatus;
    let statusWanted: string = status;
    const keepForm = (next: DRGroupForm[]) => { form = next; setGroups(next); };
    const keepKnown = (next: DRGroupForm[]) => { known = next; setOriginalGroups(next); };

    setSaving(true);
    if (storedUnknown.current) {
      try {
        const { plan, groups: read } = await readStoredPlan(savedPlanId);
        const { stored, madeIds } = matchStoredGroups(read, form, known, sentGroups.current);
        keepForm(form.map((group) => (madeIds.has(group.localId) ? { ...group, id: madeIds.get(group.localId) } : group)));
        keepKnown(stored);
        statusThere = plan.status;
        setStoredStatus(plan.status);
        // A status nobody chose here is not a change, whatever it is by now.
        if (!statusChosen.current) {
          statusWanted = plan.status;
          setStatus(plan.status as PlanStatus);
        }
        storedUnknown.current = false;
        sentGroups.current.clear();
      } catch (err) {
        fail([t('dRPlanEditor.storedUnread'), loadErrorFromThrown(err)?.message].filter(Boolean).join(' '));
        setSaving(false);
        return;
      }
    }

    // The step configuration is stored as a whole, and this one would go out
    // without its host.
    const missingHost = form.find((group) => {
      const stored = known.find((entry) => entry.localId === group.localId);
      return keepsHiddenHost(group) && !!stored
        && JSON.stringify(restoreConfigFromGroup(group)) !== JSON.stringify(restoreConfigFromGroup(stored));
    });
    if (missingHost) {
      fail(t('dRPlanEditor.rebuildHostNotShown', { group: missingHost.name.trim() }));
      setSaving(false);
      return;
    }

    // #6382: saving changes spans N+1 requests and cannot be rolled back from
    // here, so track what landed. On a mid-sequence failure the operator is told
    // the save was partial and the caller refetches.
    let wroteSomething = false;
    /** For every write of this save: one that got no answer leaves the stored plan unknown. */
    const answers = {
      friendly,
      suppressErrorToast: (...answer: Parameters<typeof suppressLostAnswerToast>) => {
        const lost = suppressLostAnswerToast(...answer);
        if (lost) storedUnknown.current = true;
        return lost;
      },
    };
    const patchGroup = async (group: DRGroupForm, changes: Partial<GroupFields>) => {
      await runAction({
        ...answers,
        request: () =>
          fetchWithAuth(`/dr/plans/${savedPlanId}/groups/${group.id}`, {
            method: 'PATCH',
            body: JSON.stringify(changes),
          }),
        errorFallback: `Failed to update group "${group.name}"`,
      });
    };
    try {
      await runAction({
        ...answers,
        request: () =>
          fetchWithAuth(`/dr/plans/${savedPlanId}`, {
            method: 'PATCH',
            body: JSON.stringify({ ...planBody, ...(statusWanted !== statusThere && { status: statusWanted }) }),
          }),
        errorFallback: 'Failed to update plan',
      });
      wroteSomething = true;
      setStoredStatus(statusWanted);
      statusChosen.current = false;

      // Ids of the groups in this form that exist, by form key. A removed group is
      // not among them, so nothing keeps depending on it.
      const writtenIds = new Map(form.flatMap((group) => (group.id ? [[group.localId, group.id] as const] : [])));
      const keyOfId = new Map([...known, ...form].flatMap((group) => (group.id ? [[group.id, group.localId] as const] : [])));
      const { numbers, renumbered } = groupSequences(form, known);
      const order = new Map(known.map((group): [string, StoredOrder] => [group.localId, {
        sequence: group.sequence ?? 0,
        dependsOnGroupKey: group.dependsOnGroupKey && (keyOfId.get(group.dependsOnGroupKey) ?? null),
      }]));
      const toClear = dependenciesToClear(form, numbers, order);
      for (const index of toClear) order.get(form[index]!.localId)!.dependsOnGroupKey = null;
      const inOrder = writeOrder(form, numbers, order);
      // A save can stop halfway. `known` follows what is stored, so the next save
      // compares with that; a half-written order is numbered again.
      let compared = known;
      if (renumbered) keepKnown(known.map((group) => ({ ...group, sequence: undefined })));

      for (const index of toClear) {
        const group = form[index]!;
        await patchGroup(group, { dependsOnGroupId: null });
        const cleared = (entry: DRGroupForm) => (entry.id === group.id ? { ...entry, dependsOnGroupKey: null } : entry);
        compared = compared.map(cleared);
        keepKnown(known.map(cleared));
      }

      for (const index of inOrder) {
        const group = form[index]!;
        const sequence = numbers[index]!;
        const fields = groupFields(
          group,
          sequence,
          (group.dependsOnGroupKey && writtenIds.get(group.dependsOnGroupKey)) || null,
        );
        // As it is stored: the dependency by its id.
        const written = { ...group, sequence, dependsOnGroupKey: fields.dependsOnGroupId };

        if (group.id) {
          const changes = changedFields(fields, compared.find((entry) => entry.id === group.id));
          if (Object.keys(changes).length === 0) continue;
          await patchGroup(group, changes);
          keepKnown(known.map((entry) => (entry.id === group.id ? written : entry)));
        } else {
          sentGroups.current.set(group.localId, sentGroup(group));
          const id = await runAction<string>({
            ...answers,
            request: () =>
              fetchWithAuth(`/dr/plans/${savedPlanId}/groups`, {
                method: 'POST',
                body: JSON.stringify({
                  ...fields,
                  dependsOnGroupId: fields.dependsOnGroupId ?? undefined,
                  estimatedDurationMinutes: fields.estimatedDurationMinutes ?? undefined,
                }),
              }),
            errorFallback: `Failed to create group "${group.name}"`,
            parseSuccess: (payload) => {
              const row = isRecord(payload) && isRecord(payload.data) ? payload.data : payload;
              if (!isRecord(row) || typeof row.id !== 'string') throw new Error('group without an id');
              return row.id;
            },
          });
          sentGroups.current.delete(group.localId);
          writtenIds.set(group.localId, id);
          keepForm(form.map((entry) => (entry.localId === group.localId ? { ...entry, id } : entry)));
          keepKnown([...known, { ...written, id }]);
        }
      }

      // Last group first and one at a time: the server refuses to remove a group
      // another one still depends on, and a group only depends on earlier ones.
      // Every failure is reported, not just the first.
      const removalFailures: unknown[] = [];
      const removedGroups = known.filter(
        (group) => group.id && !form.some((current) => current.id === group.id)
      );
      for (const group of removedGroups.reverse()) {
        try {
          await runAction({
            ...answers,
            request: async () => {
              const response = await fetchWithAuth(`/dr/plans/${savedPlanId}/groups/${group.id}`, { method: 'DELETE' });
              // Already gone, for one because the answer to an earlier try was lost.
              return response.status === 404 ? new Response('{}', { status: 200 }) : response;
            },
            errorFallback: `Failed to remove group "${group.name}"`,
          });
          keepKnown(known.filter((entry) => entry.id !== group.id));
        } catch (err) {
          removalFailures.push(err);
        }
      }
      const unanswered = removalFailures.find(gotNoAnswer);
      if (unanswered) throw unanswered;
      if (removalFailures.length > 0) {
        throw new ActionError(removalFailures.map((err) => (err instanceof Error ? err.message : String(err))).join(' '), 400);
      }

      showToast({ type: 'success', message: 'Recovery plan saved.' });
      onSaved();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to save plan';
      if (gotNoAnswer(err)) fail(t('dRPlanEditor.saveUnanswered'));
      else if (wroteSomething) fail(t('dRPlanEditor.partialSaveFailure', { message }));
      else fail(message);
      if (wroteSomething || storedUnknown.current) {
        // What the form was opened with is no longer what is stored: typed again, it is a change too.
        setOpened('');
        onPartialSave?.();
      }
    } finally {
      setSaving(false);
    }
  }, [
    description,
    groups,
    groupReadiness,
    name,
    onPartialSave,
    onSaved,
    originalGroups,
    rpoTargetMinutes,
    rtoTargetMinutes,
    savedPlanId,
    status,
    storedStatus,
    t,
  ]);

  // A save goes on after the dialog is gone, and its outcome would then land on
  // whichever plan is opened next.
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: formReady
      && enteredValues({ name, description, rpo: rpoTargetMinutes, rto: rtoTargetMinutes, status, groups }) !== opened,
    busy: saving,
    onClose,
    // It lies over the tabs and stays when one of them changes.
    closesOnHash: false,
  });

  return (
    <>
    <Dialog
      open={open}
      onClose={requestClose}
      title={isEdit ? 'Edit Recovery Plan' : 'Create Recovery Plan'}
      maxWidth="5xl"
      alignTop
      className="flex max-h-[92vh] flex-col overflow-hidden"
    >
      <div className="flex shrink-0 items-center justify-between border-b px-6 py-4">
        <div>
          <h2 className="text-lg font-semibold text-foreground">
            {isEdit ? 'Edit Recovery Plan' : 'Create Recovery Plan'}
          </h2>
          <p className="text-sm text-muted-foreground">
            {t('dRPlanEditor.defineRecoveryObjectivesSequenceGroupsAndAssignDevices')} </p>
        </div>
        <button
          type="button"
          onClick={requestClose}
          disabled={saving}
          aria-label={t('common:actions.close')}
          className="rounded-md p-1 hover:bg-muted disabled:opacity-50"
        >
          <X className="h-4 w-4 text-muted-foreground" />
        </button>
      </div>

      <StateRegion label={isEdit ? 'Edit Recovery Plan' : 'Create Recovery Plan'} className="min-h-0 flex-1 space-y-6 overflow-y-auto p-6">
        {error && (
          <div
            ref={errorRef}
            className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            {error.message}
          </div>
        )}

        {loadError ? (
          <ErrorState
            testId="dr-plan-load-failed"
            title={t('dRPlanEditor.loadFailed')}
            message={loadError.message}
            onRetry={loadError.retryable ? () => setLoadAttempt((attempt) => attempt + 1) : undefined}
          />
        ) : !formReady ? (
          <div className="py-12 text-center">
            <Loader2 className="mx-auto h-6 w-6 animate-spin text-primary" />
            <p className="mt-3 text-sm text-muted-foreground">{t('dRPlanEditor.loadingPlanEditor')}</p>
          </div>
        ) : (
          <>
            <section className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_180px_180px_140px]">
              <div className="space-y-4 rounded-lg border p-4">
                <div>
                  <label htmlFor="dr-plan-name" className="mb-1 block text-xs font-medium text-muted-foreground">
                    {t('dRPlanEditor.planName')} </label>
                  <input
                    id="dr-plan-name"
                    ref={nameInputRef}
                    aria-invalid={error?.field === 'name' && !name.trim() ? true : undefined}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    placeholder={t('dRPlanEditor.branchOfficeFailover')}
                    className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                  />
                </div>
                <div>
                  <label htmlFor="dr-plan-description" className="mb-1 block text-xs font-medium text-muted-foreground">
                    {t('dRPlanEditor.description')} </label>
                  <textarea
                    id="dr-plan-description"
                    value={description}
                    onChange={(event) => setDescription(event.target.value)}
                    rows={4}
                    placeholder={t('dRPlanEditor.whatThisPlanCoversAndWhenItShould')}
                    className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                  />
                </div>
              </div>

              <div className="rounded-lg border bg-muted/20 p-4">
                <label htmlFor="dr-plan-rpo" className="mb-1 block text-xs font-medium text-muted-foreground">
                  {t('dRPlanEditor.rpoTarget')} </label>
                <input
                  id="dr-plan-rpo"
                  type="number"
                  min={1}
                  value={rpoTargetMinutes}
                  onChange={(event) => setRpoTargetMinutes(event.target.value)}
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                />
                <p className="mt-2 text-xs text-muted-foreground">{t('dRPlanEditor.minutesOfAllowableDataLoss')}</p>
              </div>

              <div className="rounded-lg border bg-muted/20 p-4">
                <label htmlFor="dr-plan-rto" className="mb-1 block text-xs font-medium text-muted-foreground">
                  {t('dRPlanEditor.rtoTarget')} </label>
                <input
                  id="dr-plan-rto"
                  type="number"
                  min={1}
                  value={rtoTargetMinutes}
                  onChange={(event) => setRtoTargetMinutes(event.target.value)}
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                />
                <p className="mt-2 text-xs text-muted-foreground">{t('dRPlanEditor.minutesToRestoreService')}</p>
              </div>

              <div className="rounded-lg border bg-muted/20 p-4">
                <p className="text-xs font-medium text-muted-foreground">{t('dRPlanEditor.coverage')}</p>
                <p className="mt-2 text-2xl font-semibold text-foreground">{selectedDeviceCount}</p>
                <p className="mt-1 text-xs text-muted-foreground">{t('dRPlanEditor.uniqueDevicesInThePlan')}</p>
                {isEdit && (
                  <div className="mt-4">
                    <label htmlFor="dr-plan-status" className="mb-1 block text-xs font-medium text-muted-foreground">
                      {t('dRPlanEditor.status')} </label>
                    <select
                      id="dr-plan-status"
                      value={status}
                      onChange={(event) => {
                        statusChosen.current = true;
                        setStatus(event.target.value as PlanStatus);
                      }}
                      className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                    >
                      <option value="draft">{t('dRPlanEditor.draft')}</option>
                      <option value="active">{t('dRPlanEditor.active')}</option>
                      <option value="archived">{t('dRPlanEditor.archived')}</option>
                    </select>
                  </div>
                )}
              </div>
            </section>

            <section className="space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-base font-semibold text-foreground">{t('dRPlanEditor.recoveryGroups')}</h3>
                  <p className="text-sm text-muted-foreground">
                    {t('dRPlanEditor.orderGroupsFromEarliestRestoreStepToLatest')} </p>
                </div>
                <button
                  type="button"
                  onClick={() => setGroups((prev) => [...prev, createEmptyGroup()])}
                  className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted"
                >
                  <Plus className="h-4 w-4" />
                  {t('dRPlanEditor.addGroup')} </button>
              </div>

              <div className="space-y-4">
                {groups.map((group, index) => {
                  return (
                    <DRPlanGroupCard
                      key={group.localId}
                      group={group}
                      index={index}
                      total={groups.length}
                      dependencyOptions={groups.slice(0, index)}
                      laterDependency={laterDependency(groups, index)}
                      onChange={(updater) => updateGroup(group.localId, updater)}
                      onMove={(direction) => moveGroup(index, direction)}
                      onRemove={() => removeGroup(group.localId)}
                      onCanSubmitChange={(canSubmit) =>
                        setGroupReadiness((current) =>
                          current[group.localId] === canSubmit
                            ? current
                            : { ...current, [group.localId]: canSubmit }
                        )
                      }
                    />
                  );
                })}
              </div>
            </section>
          </>
        )}
      </StateRegion>

      <div className="flex shrink-0 items-center justify-between border-t px-6 py-4">
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          <Layers3 className="h-4 w-4 text-primary" />
          {formReady && (
            <>
              {t('dRPlanEditor.groupCount', { count: groups.length })} {t('dRPlanEditor.covering')} {t('dRPlanEditor.uniqueDeviceCount', { count: selectedDeviceCount })}
            </>
          )}
        </div>
        <div className="flex gap-3">
          <button
            type="button"
            onClick={requestClose}
            disabled={saving}
            className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50"
          >
            {t('dRPlanEditor.cancel')} </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={!formReady || saving || groups.some((group) => groupReadiness[group.localId] !== true)}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            {t('dRPlanEditor.savePlan')} </button>
        </div>
      </div>
    </Dialog>
    {discardDialog}
    </>
  );
}
