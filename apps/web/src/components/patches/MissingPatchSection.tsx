/**
 * The Compliance tab narrowed to the devices missing one patch
 * (`#compliance&patch=<patch id>`): which patch the address names, its name,
 * and the section above the list that says so and removes the filter.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { navigateTo } from '@/lib/navigation';
import { useHashState } from '@/lib/useHashState';
import { fetchWithAuth } from '../../stores/auth';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion } from '../shared/states';
import { parsePatchesHash, withoutMissingPatch, type MissingPatch } from './patchesHash';

type NameState =
  | { status: 'loading' | 'notFound' | 'failed' }
  | { status: 'loaded'; title: string };

export interface MissingPatchState {
  /** Whether the address narrows the list to one patch, also when it does not say which. */
  active: boolean;
  /** The patch, once the address names one that can be read. */
  patchId: string | null;
  title: string | null;
  name: NameState['status'];
  /** False while there is no list to show: the address names no patch, or one that does not exist. */
  listed: boolean;
  /** Changes with the filter. */
  key: string;
  /** Increases each time a link followed on this page chose a patch. */
  followed: number;
  retry(): Promise<void>;
  remove(): void;
}

const keyOf = (value: MissingPatch | null): string => (value ? value.id ?? 'unreadable' : '');

// The link is followed on another tab too: this one mounts after the address has changed.
let linkFollowed = false;
/** Called when a link of this page to a narrowed list is followed: the list's heading then takes the focus. */
export const noteMissingPatchLinkFollowed = (): void => { linkFollowed = true; };

export function useMissingPatch(): MissingPatchState {
  // The key, not the object, so an unrelated hash change renders nothing.
  const [key, setKey] = useHashState<string>('', (hash) => keyOf(parsePatchesHash(hash).missingPatch));
  const patchId = key && key !== 'unreadable' ? key : null;

  const [name, setName] = useState<{ patchId: string | null; state: NameState }>({ patchId: null, state: { status: 'loading' } });
  const seq = useRef(0);
  const load = useCallback(async () => {
    const request = ++seq.current;
    if (!patchId) return;
    let state: NameState;
    try {
      const response = await fetchWithAuth(`/patches/${patchId}`);
      if (request !== seq.current) return;
      if (response.status === 401) {
        void navigateTo('/login', { replace: true });
        return;
      }
      if (response.status === 404) {
        state = { status: 'notFound' };
      } else {
        const title = response.ok ? ((await response.json()) as { title?: unknown } | null)?.title : undefined;
        state = typeof title === 'string' && title ? { status: 'loaded', title } : { status: 'failed' };
      }
    } catch (err) {
      console.error('[patches] the name of the patch could not be read', err);
      state = { status: 'failed' };
    }
    if (request === seq.current) setName({ patchId, state });
  }, [patchId]);
  useEffect(() => {
    void load();
    return () => { seq.current += 1; };
  }, [load]);

  const [followed, setFollowed] = useState(0);
  useEffect(() => {
    let shown = keyOf(parsePatchesHash(window.location.hash).missingPatch);
    if (shown && linkFollowed) setFollowed((n) => n + 1);
    linkFollowed = false;
    const onHashChange = () => {
      const next = keyOf(parsePatchesHash(window.location.hash).missingPatch);
      if (next && (next !== shown || linkFollowed)) setFollowed((n) => n + 1);
      linkFollowed = false;
      shown = next;
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const remove = useCallback(() => {
    setKey('');
    // A step in the history: Back returns to the narrowed list.
    window.location.hash = withoutMissingPatch(window.location.hash);
  }, [setKey]);

  // The name of another patch is not this one's.
  const state: NameState = name.patchId === patchId ? name.state : { status: 'loading' };
  return {
    active: key !== '',
    patchId,
    title: patchId && state.status === 'loaded' ? state.title : null,
    name: state.status,
    listed: key === '' || (patchId !== null && state.status !== 'notFound'),
    key,
    followed,
    retry: load,
    remove,
  };
}

/** Names the patch above the list, says whose devices are listed, and removes the filter. */
export function MissingPatchSection({ missing, orgName, onShowAll }: {
  missing: MissingPatchState;
  /** The organization in the header; null for all of them. */
  orgName: string | null;
  onShowAll(): void;
}) {
  const { t } = useTranslation('patches');
  const heading = useRef<HTMLHeadingElement>(null);
  // The link that was followed is gone, or above: go on from what it opened. A page opened with the filter keeps its focus.
  useEffect(() => {
    if (missing.followed > 0) heading.current?.focus();
  }, [missing.followed]);
  const unreadable = missing.patchId === null;
  return (
    <section
      aria-labelledby="missing-patch-heading"
      data-testid="missing-patch"
      className="flex flex-wrap items-start justify-between gap-3 rounded-md border bg-muted/40 px-4 py-3 text-sm"
    >
      <div className="min-w-0 flex-1 basis-60 space-y-1">
        <h2 id="missing-patch-heading" ref={heading} tabIndex={-1} className="break-words text-base font-semibold outline-none">
          {missing.title ? t('missingPatch.heading', { patch: missing.title }) : t('missingPatch.headingUnnamed')}
        </h2>
        {unreadable ? (
          <p>{t('missingPatch.unreadable')}</p>
        ) : missing.name === 'notFound' ? (
          <p>{t('missingPatch.notFound')}</p>
        ) : (
          <>
            <p className="text-muted-foreground">
              {orgName ? t('missingPatch.scopeOrg', { org: orgName }) : t('missingPatch.scopeAll')}
            </p>
            <p className="text-muted-foreground">
              {t('missingPatch.installNote', { action: t('patchComplianceView.confirm.installAction') })}
            </p>
          </>
        )}
        <StateRegion label={t('missingPatch.headingUnnamed')}>
          {!unreadable && missing.name === 'failed' && (
            <ReadFailed message={t('missingPatch.nameFailed')} onRetry={missing.retry} testId="missing-patch-failed" />
          )}
        </StateRegion>
      </div>
      <button
        type="button"
        onClick={onShowAll}
        data-testid="missing-patch-show-all"
        className="shrink-0 rounded-md border bg-background px-3 py-1.5 text-sm font-medium hover:bg-muted"
      >
        {t('missingPatch.showAll')}
      </button>
    </section>
  );
}
