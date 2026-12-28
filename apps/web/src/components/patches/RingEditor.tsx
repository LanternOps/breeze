import { useEffect, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { replaceUrl, seedRouterHistoryState } from '../../lib/replaceUrl';
import { useUnsavedGuard } from '../settings/partnerSettings/useUnsavedGuard';
import HashLink from '../shared/HashLink';
import { PageHeader } from '../shared/PageHeader';
import { AccessDenied, LoadErrorState, LoadingState, NotFoundState, StateRegion, type LoadError } from '../shared/states';
import UpdateRingForm, { DiscardRingChangesDialog, type UpdateRingFormValues } from './UpdateRingForm';
import type { RingHeldCount, UpdateRingItem } from './UpdateRingList';
import { NEW_RING, ringEditorFromHash, withRingEditor } from './patchesHash';

type Props = {
  /** The ring the address names, or `NEW_RING`. Mount with it as the `key`. */
  target: string;
  rings: UpdateRingItem[];
  loading: boolean;
  failure: LoadError | null;
  onRetry: () => unknown;
  /** Whether the viewer may change rings; undefined while that is not known. */
  mayEdit: boolean | undefined;
  /** Why not, when there is more to say than that access is missing. */
  deniedReason?: string;
  /** Saves; true when it worked. The outcome has been told. */
  onSave: (ring: UpdateRingItem | null, values: UpdateRingFormValues) => Promise<boolean>;
  /** Shows the list in place of the editor, whose address must not stay in the history. */
  onSaved: () => void;
  previewHeld: (ringId: string, values: UpdateRingFormValues) => Promise<RingHeldCount>;
};

// Browsers call the listeners on window in the order they were added, some of them capture or
// not. This one is added when the module loads, so it comes before those of the page, which
// would close the editor before it could ask.
let onAddressChange: ((event: HashChangeEvent) => void) | null = null;
if (typeof window !== 'undefined') {
  window.addEventListener('hashchange', (event) => onAddressChange?.(event), true);
}

/** What the form was opened with. It outlives a later read of the rings, so what was typed does too. */
type Subject = { ring: UpdateRingItem | null; orders: number[] };

/**
 * The update ring editor: a view of its own in place of the tabs, at
 * `#rings/<ring id>` or `#rings/new` (#14905). Every way out changes the
 * address, and a change of address is where unsaved input is asked about.
 */
export default function RingEditor({ target, rings, loading, failure, onRetry, mayEdit, deniedReason, onSave, onSaved, previewHeld }: Props) {
  const { t } = useTranslation('patches');
  const isNew = target === NEW_RING;
  const listed = isNew ? undefined : rings.find((ring) => ring.id === target);

  const [subject, setSubject] = useState<Subject | null>(null);
  // A new ring takes the order after the last one, so it waits for the rings.
  const known = isNew ? !loading && (failure === null || rings.length > 0) : listed !== undefined;
  if (subject === null && mayEdit && known) setSubject({ ring: listed ?? null, orders: rings.map((ring) => ring.ringOrder) });

  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  // Set where the input is given up or saved, before the address changes.
  const settled = useRef(false);
  /** The address that was asked for while there was unsaved input. */
  const [leavingTo, setLeavingTo] = useState<string | null>(null);
  useUnsavedGuard(dirty && !settled.current, t('updateRingForm.discardChanges.message'));

  const latest = useRef({ dirty, target, leavingTo });
  latest.current = { dirty, target, leavingTo };
  useEffect(() => {
    const page = window.location.pathname;
    const onHashChange = (event: HashChangeEvent) => {
      const { hash, pathname } = window.location;
      if (pathname !== page || settled.current || !latest.current.dirty) return;
      if (ringEditorFromHash(hash) === latest.current.target) return;
      event.stopImmediatePropagation();
      replaceUrl(event.oldURL);
      setLeavingTo(hash);
    };
    onAddressChange = onHashChange;
    return () => { if (onAddressChange === onHashChange) onAddressChange = null; };
  }, []);

  const goTo = (hash: string) => {
    window.location.hash = hash;
    seedRouterHistoryState();
  };
  const leave = (hash: string) => {
    settled.current = true;
    goTo(hash);
  };

  const save = async (values: UpdateRingFormValues) => {
    if (!subject || saving) return;
    setSaving(true);
    try {
      if (await onSave(subject.ring, values) && mounted.current) {
        settled.current = true;
        onSaved();
        // Asked for while the save was on its way: nothing is lost now, so go there.
        if (latest.current.leavingTo !== null) goTo(latest.current.leavingTo);
      }
    } finally {
      if (mounted.current) setSaving(false);
    }
  };
  // The person can have left while the save was on its way.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const ring = subject?.ring;
  const title = isNew ? t('patchesPage.ringModal.createTitle') : t('patchesPage.ringModal.editTitle');
  const submitLabel = saving
    ? (isNew ? t('patchesPage.actions.creating') : t('patchesPage.actions.saving'))
    : (isNew ? t('patchesPage.actions.createRing') : t('patchesPage.actions.saveChanges'));

  return (
    <div className="max-w-3xl space-y-6" data-testid="ring-editor">
      <HashLink
        hash={withRingEditor(null)}
        data-testid="ring-editor-back"
        className="inline-flex min-h-6 items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        {t('patchesPage.tabs.updateRings')}
      </HashLink>
      <PageHeader title={title} description={ring?.name} />
      <StateRegion label={title}>
        {subject ? (
          <UpdateRingForm
            onSubmit={save}
            onCancel={() => goTo(withRingEditor(null))}
            onDirtyChange={setDirty}
            existingRingOrders={subject.orders}
            previewHeld={ring ? (values) => previewHeld(ring.id, values) : undefined}
            submitLabel={submitLabel}
            loading={saving}
            usage={ring ? { deviceCount: ring.deviceCount } : undefined}
            defaultValues={ring ? {
              name: ring.name,
              description: ring.description ?? undefined,
              ringOrder: ring.ringOrder,
              deferralDays: ring.deferralDays,
              deadlineDays: ring.deadlineDays,
              gracePeriodHours: ring.gracePeriodHours,
              autoApprove: ring.autoApprove ?? { enabled: false, severities: [], deferralDays: 0 },
              categoryRules: ring.categoryRules,
              appRules: ring.appRules ?? [],
              featureUpdates: ring.featureUpdates,
              holdFailingVersions: ring.holdFailingVersions,
              restorePreviousOnMissing: ring.restorePreviousOnMissing,
            } : undefined}
          />
        ) : mayEdit === false ? (
          <AccessDenied message={deniedReason} testId="ring-editor-denied" />
        ) : loading || mayEdit === undefined ? (
          <LoadingState layout="rows" label={t('patchesPage.loadingRings')} testId="ring-editor-loading" />
        ) : failure ? (
          <LoadErrorState error={failure} onRetry={onRetry} title={t('patchesPage.errors.fetchRingsSentence')} testId="ring-editor-failed" />
        ) : (
          <NotFoundState
            object={t('updateRingList.table.ring')}
            homeHref={`/patches${withRingEditor(null)}`}
            testId="ring-editor-not-found"
          />
        )}
      </StateRegion>
      <DiscardRingChangesDialog
        open={leavingTo !== null}
        onClose={() => setLeavingTo(null)}
        onConfirm={() => { if (leavingTo !== null) leave(leavingTo); }}
      />
    </div>
  );
}
