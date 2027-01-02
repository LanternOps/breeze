import { useEffect, useMemo, useRef, useState, type FormEvent, type JSX, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { useUnsavedForm } from '../settings/unsavedForms';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { Dialog } from '../shared/Dialog';
import FeatureGate from '../shared/FeatureGate';
import ReadFailed from '../shared/ReadFailed';
import { Switch } from '../shared/Switch';
import { runC2cAction } from './c2cAction';
import {
  ALL_SCOPES, changesOf, createBodyOf, draftOf, EMPTY_DRAFT, FREQUENCIES, problemsOf, SCOPES_BY_PROVIDER, showsDay, showsTime,
  unreadableParts, WEEKDAYS, withStoredPart, type ConfigDraft, type DraftProblem, type JsonPart,
} from './c2cConfigDraft';
import { useProviderLabel, useScopeLabel } from './c2cCells';
import { isRevoked, type C2CConfig, type C2CConnection } from './c2cTypes';
import { useKeptList, type KeptList } from './useKeptList';

interface C2CConfigFormProps {
  orgId: string;
  /** The configuration to edit, as it was when the form opened; null creates one. */
  config: C2CConfig | null;
  connections: KeptList<C2CConnection>;
  onClose(): void;
  /** A request ended, however it ended: the list must be read again. */
  onSettled(): void;
}

interface StorageConfig {
  id: string;
  name: string;
}

const FIELD = 'w-full rounded-md border bg-background px-3 py-2 text-sm disabled:opacity-60';

// Cloud Backup is a hidden feature: a file that calls its API carries the gate.
export function C2CConfigForm(props: C2CConfigFormProps): JSX.Element {
  return (
    <FeatureGate feature="c2c_backup">
      <ConfigForm {...props} />
    </FeatureGate>
  );
}

function Field({ id, label, hint, error, children }: {
  id: string;
  label: string;
  hint?: string;
  error?: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-sm font-medium">{label}</label>
      {children}
      {hint && <p id={`${id}-hint`} className="mt-1 text-xs text-muted-foreground">{hint}</p>}
      {error && <p role="alert" className="mt-1 text-xs text-destructive">{error}</p>}
    </div>
  );
}

function ConfigForm({ orgId, config, connections, onClose, onSettled }: C2CConfigFormProps): JSX.Element {
  const { t } = useTranslation('common');
  const providerLabel = useProviderLabel();
  const scopeLabel = useScopeLabel();
  const [stored] = useState(() => (config ? draftOf(config) : EMPTY_DRAFT));
  const [kept] = useState<readonly JsonPart[]>(() => (config ? unreadableParts(config) : []));
  const [draft, setDraft] = useState<ConfigDraft>(stored);
  const [replaced, setReplaced] = useState<ReadonlySet<JsonPart>>(new Set());
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const storage = useKeptList<StorageConfig>('storage', (signal) =>
    fetchWithAuth('/backup/configs', { orgIdOverride: orgId, signal }));

  const set = (values: Partial<ConfigDraft>) => setDraft((prev) => ({ ...prev, ...values }));
  const changes = useMemo(
    () => (config ? changesOf(draft, stored, replaced) : createBodyOf(draft)),
    [config, draft, stored, replaced],
  );
  const problems = problemsOf(draft, changes, replaced);
  const nothingToSave = config !== null && Object.keys(changes).length === 0 && problems.length === 0;

  const connectionRows = connections.rows ?? [];
  const connection = connectionRows.find((row) => row.id === draft.connectionId);
  // Without the connection its provider is not known, so an edit offers only what is stored.
  const scopes = config && !connection ? ALL_SCOPES.filter((scope) => scope === stored.backupScope) : scopesFor(connection);
  const storageRows = storage.rows ?? [];
  const storageListed = storageRows.some((row) => row.id === draft.storageConfigId);

  const storageUnread = [
    t('longTail.c2c.configForm.storageUnread'),
    ...(stored.storageConfigId ? [t('longTail.c2c.configForm.storedKept')] : []),
  ].join(' ');

  const errorOf = (field: DraftProblem['field']): string | undefined => {
    const problem = tried ? problems.find((entry) => entry.field === field) : undefined;
    if (!problem) return undefined;
    if (problem.field === 'targetUsers') return t('longTail.c2c.configForm.problems.targetUsers', { value: problem.value });
    if (problem.field === 'keepDays' || problem.field === 'keepVersions') {
      return t('longTail.c2c.configForm.problems.wholeNumber', { max: problem.max });
    }
    return t(/* i18n-dynamic */ `longTail.c2c.configForm.problems.${problem.field}`);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (inFlight.current || nothingToSave) return;
    if (problems.length > 0) {
      setTried(true);
      return;
    }
    inFlight.current = true;
    setSaving(true);
    setUnknown(false);
    const name = config?.name ?? draft.name.trim();
    const body = JSON.stringify(changes);
    const messages = {
      errorFallback: t('longTail.c2c.configForm.saveFailed', { name }),
      unknownMessage: t('longTail.c2c.configForm.saveUnknown', { name }),
      successMessage: t('longTail.c2c.configForm.saved', { name: draft.name.trim() }),
    };
    const outcome = config
      ? await runC2cAction({
          ...messages,
          orgId,
          request: () => fetchWithAuth(`/c2c/configs/${config.id}`, { method: 'PATCH', orgIdOverride: orgId, body }),
        })
      : await runC2cAction({
          ...messages,
          orgId,
          request: () => fetchWithAuth('/c2c/configs', { method: 'POST', orgIdOverride: orgId, body }),
        });
    inFlight.current = false;
    setSaving(false);
    if (outcome.kind === 'signedOut') return;
    onSettled();
    // Back can have closed the form meanwhile; another one may be open by now.
    if (!mounted.current) return;
    if (outcome.kind === 'done') onClose();
    else if (outcome.kind === 'unknown') setUnknown(true);
  };

  const dirty = replaced.size > 0 || JSON.stringify(draft) !== JSON.stringify(stored);
  useUnsavedForm(dirty);
  const { requestClose: close, discardDialog } = useDiscardGuard({ dirty, busy: saving, onClose });

  /** A stored part the form has no field for: named, kept, and only replaced on purpose. */
  const orKept = (part: JsonPart, fields: ReactNode): ReactNode => {
    if (!config || !kept.includes(part)) return fields;
    if (replaced.has(part)) {
      return (
        <div>
          {fields}
          <button
            type="button"
            className="mt-1 text-xs font-medium underline"
            onClick={() => {
              setReplaced((prev) => new Set([...prev].filter((other) => other !== part)));
              setDraft((prev) => withStoredPart(prev, stored, part));
            }}
          >
            {t('longTail.c2c.configForm.keepStored')}
          </button>
        </div>
      );
    }
    return (
      <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs" data-testid={`c2c-config-kept-${part}`}>
        <p className="font-medium">{t(/* i18n-dynamic */ `longTail.c2c.configForm.parts.${part}`)}</p>
        <p>{t('longTail.c2c.configForm.keptValue')}</p>
        <code className="block break-all">{JSON.stringify(config[part])}</code>
        <button
          type="button"
          className="mt-1 font-medium underline"
          onClick={() => setReplaced((prev) => new Set(prev).add(part))}
        >
          {t('longTail.c2c.configForm.setNew')}
        </button>
      </div>
    );
  };

  const title = config ? t('longTail.c2c.configForm.editTitle', { name: config.name }) : t('longTail.c2c.C2CDashboard.configActions.new');
  return (
    <>
    <Dialog open onClose={close} title={title} labelledBy="c2c-config-form-title" maxWidth="lg" alignTop dismissOnBackdrop={false} className="p-6">
      <form noValidate onSubmit={(event) => void submit(event)} className="space-y-4">
        <h2 id="c2c-config-form-title" className="text-lg font-semibold">{title}</h2>

        <Field id="c2c-config-name" label={t('common:labels.name')} error={errorOf('name')}>
          <input id="c2c-config-name" type="text" className={FIELD} value={draft.name} onChange={(e) => set({ name: e.target.value })} />
        </Field>

        {config ? (
          <div className="text-sm">
            <span className="font-medium">{t('longTail.c2c.configForm.connection')}: </span>
            {connection?.displayName ?? (connections.rows === null && connections.loading ? t('stateParts.loading') : connections.rows === null
              ? t('longTail.c2c.configForm.unreadConnection', { id: config.connectionId })
              : t('longTail.c2c.configForm.unknownConnection', { id: config.connectionId }))}
            {connection && isRevoked(connection) && (
              <p className="mt-1 text-xs text-muted-foreground">
                {t('longTail.c2c.C2CDashboard.configActions.connectionRemoved', { name: connection.displayName })}
                {draft.isActive && ` ${t('longTail.c2c.C2CDashboard.configActions.switchOffRemoved')}`}
              </p>
            )}
          </div>
        ) : (
          <Field id="c2c-config-connection" label={t('longTail.c2c.configForm.connection')} error={errorOf('connectionId')}>
            <select
              id="c2c-config-connection"
              className={FIELD}
              value={draft.connectionId}
              onChange={(e) => {
                const next = connectionRows.find((row) => row.id === e.target.value);
                set({
                  connectionId: e.target.value,
                  // Another provider backs up other things.
                  backupScope: scopesFor(next).includes(draft.backupScope) ? draft.backupScope : '',
                });
              }}
            >
              <option value="">{t('longTail.c2c.configForm.choose')}</option>
              {connectionRows.filter((row) => !isRevoked(row)).map((row) => (
                <option key={row.id} value={row.id}>{`${row.displayName} · ${providerLabel(row.provider)}`}</option>
              ))}
            </select>
          </Field>
        )}

        <Field id="c2c-config-scope" label={t('longTail.c2c.configForm.scope')} error={errorOf('backupScope')}>
          <select id="c2c-config-scope" className={FIELD} value={draft.backupScope} onChange={(e) => set({ backupScope: e.target.value })}>
            {!config && <option value="">{t('longTail.c2c.configForm.choose')}</option>}
            {config && !scopes.includes(stored.backupScope) && (
              <option value={stored.backupScope}>{t('longTail.c2c.configForm.storedOption', { value: stored.backupScope })}</option>
            )}
            {scopes.map((scope) => (
              <option key={scope} value={scope}>{scopeLabel(scope)}</option>
            ))}
          </select>
        </Field>

        {orKept('targetUsers', (
          <Field
            id="c2c-config-users"
            label={t('longTail.c2c.configForm.parts.targetUsers')}
            hint={t('longTail.c2c.configForm.usersHint')}
            error={errorOf('noUsers') ?? errorOf('targetUsers')}
          >
            <textarea
              id="c2c-config-users"
              rows={3}
              aria-describedby="c2c-config-users-hint"
              className={FIELD}
              value={draft.targetUsers}
              onChange={(e) => set({ targetUsers: e.target.value })}
            />
          </Field>
        ))}

        <Field id="c2c-config-storage" label={t('longTail.c2c.configForm.storage')}>
          <select id="c2c-config-storage" className={FIELD} value={draft.storageConfigId} onChange={(e) => set({ storageConfigId: e.target.value })}>
            <option value="">{t('longTail.c2c.configForm.notSet')}</option>
            {draft.storageConfigId && !storageListed && (
              <option value={draft.storageConfigId}>
                {storage.rows === null
                  ? t('longTail.c2c.configForm.storedOptionUnread', { value: draft.storageConfigId })
                  : t('longTail.c2c.configForm.storedOption', { value: draft.storageConfigId })}
              </option>
            )}
            {storageRows.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
          </select>
          {storage.error && (storage.error.retryable ? (
            <ReadFailed
              message={storageUnread}
              onRetry={storage.reload}
              retrying={storage.loading}
              testId="c2c-config-storage-error"
            />
          ) : (
            <p role="alert" className="mt-1 text-xs text-destructive" data-testid="c2c-config-storage-error">
              {storageUnread}
            </p>
          ))}
        </Field>

        {orKept('schedule', (
          <div className="grid gap-3 sm:grid-cols-3">
            <Field id="c2c-config-frequency" label={t('longTail.c2c.configForm.parts.schedule')} error={errorOf('frequency')}>
              <select id="c2c-config-frequency" className={FIELD} value={draft.frequency} onChange={(e) => set({ frequency: e.target.value })}>
                {/* The update route has no way to take a schedule away. */}
                {!stored.frequency && <option value="">{t('longTail.c2c.configForm.notSet')}</option>}
                {FREQUENCIES.map((frequency) => (
                  <option key={frequency} value={frequency}>{t(/* i18n-dynamic */ `longTail.c2c.configForm.frequencies.${frequency}`)}</option>
                ))}
              </select>
            </Field>
            {showsTime(draft, stored) && (
              <Field id="c2c-config-time" label={t('longTail.c2c.configForm.time')} error={errorOf('time')}>
                <input id="c2c-config-time" type="time" className={FIELD} value={draft.time} onChange={(e) => set({ time: e.target.value })} />
              </Field>
            )}
            {showsDay(draft, stored) && (
              <Field id="c2c-config-day" label={t('longTail.c2c.configForm.day')} error={errorOf('dayOfWeek')}>
                <select id="c2c-config-day" className={FIELD} value={draft.dayOfWeek} onChange={(e) => set({ dayOfWeek: e.target.value })}>
                  <option value="">{t('longTail.c2c.configForm.notSet')}</option>
                  {WEEKDAYS.map((day) => (
                    <option key={day} value={String(day)}>{t(/* i18n-dynamic */ `longTail.c2c.configForm.weekdays.${day}`)}</option>
                  ))}
                </select>
              </Field>
            )}
          </div>
        ))}

        {orKept('retention', (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field id="c2c-config-days" label={t('longTail.c2c.configForm.keepDays')} error={errorOf('retention') ?? errorOf('keepDays')}>
              <input id="c2c-config-days" type="text" inputMode="numeric" className={FIELD} value={draft.keepDays} onChange={(e) => set({ keepDays: e.target.value.trim() })} />
            </Field>
            <Field id="c2c-config-versions" label={t('longTail.c2c.configForm.keepVersions')} error={errorOf('keepVersions')}>
              <input id="c2c-config-versions" type="text" inputMode="numeric" className={FIELD} value={draft.keepVersions} onChange={(e) => set({ keepVersions: e.target.value.trim() })} />
            </Field>
          </div>
        ))}

        {config ? (
          <div className="flex items-center gap-3">
            <Switch checked={draft.isActive} onToggle={() => set({ isActive: !draft.isActive })} ariaLabel={t('common:states.active')} />
            <span className="text-sm">{t('common:states.active')}</span>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{t('longTail.c2c.configForm.activeAtOnce')}</p>
        )}

        {unknown && (
          <p role="alert" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm" data-testid="c2c-config-unknown">
            {t('longTail.c2c.configForm.checkFirst')}
          </p>
        )}

        <div className="flex justify-end gap-3 border-t pt-4">
          <button
            type="button"
            onClick={close}
            aria-disabled={saving || undefined}
            className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted aria-disabled:opacity-50"
          >
            {t('common:actions.cancel')}
          </button>
          <button
            type="submit"
            disabled={nothingToSave}
            aria-disabled={saving || undefined}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 aria-disabled:opacity-50"
          >
            {saving && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            {config ? t('common:actions.save') : t('common:actions.create')}
          </button>
        </div>
      </form>
    </Dialog>
    {discardDialog}
    </>
  );
}

/** What a connection can back up; everything while its provider is not known. */
function scopesFor(connection: C2CConnection | undefined): readonly string[] {
  return (connection && SCOPES_BY_PROVIDER[connection.provider]) ?? ALL_SCOPES;
}
