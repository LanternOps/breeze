import { scrollWithinNearest } from '@/lib/scrollWithin';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Eye, Loader2, Pencil, PlusCircle, Trash2, Layers } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useLive } from '@/hooks/useLive';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import { LoadErrorState, LoadingState, MissingValue, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import { ResponsiveTable, DataCard, CardField, CardActions } from '../shared/ResponsiveTable';

type TemplateRow = {
  id: string;
  name: string;
  vendor: string;
  deviceType: string;
  oidCount: number;
  /** Null when the usage could not be read, or belongs to no chosen organization. */
  usageCount: number | null;
  source: 'builtin' | 'custom';
};

type Props = {
  selectedTemplateId?: string;
  onSelectTemplate?: (templateId: string) => void;
  onCreateTemplate?: () => void;
  onTemplateDeleted?: (templateId: string) => void;
  refreshToken?: number;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function normalizeTemplate(raw: Record<string, unknown>, usageMap: Map<string, number> | null): TemplateRow {
  const id = String(raw.id ?? '');
  const source = String(raw.source ?? '').toLowerCase() === 'builtin' ? 'builtin' : 'custom';
  return {
    id,
    name: String(raw.name ?? ''),
    vendor: String(raw.vendor ?? ''),
    deviceType: String(raw.deviceClass ?? raw.deviceType ?? ''),
    oidCount: Number(raw.oidCount ?? (Array.isArray(raw.oids) ? raw.oids.length : 0)),
    usageCount: usageMap ? usageMap.get(id) ?? 0 : null,
    source
  };
}

/** The answer names only the templates that a device uses. Throws when it carries no usage at all. */
function parseTemplateUsage(payload: unknown): Map<string, number> {
  const usageRows = asRecord(asRecord(payload)?.data)?.templateUsage;
  if (!Array.isArray(usageRows)) throw new Error('No template usage in the answer of /snmp/dashboard');
  const map = new Map<string, number>();
  usageRows.forEach((item) => {
    const row = asRecord(item);
    const id = row?.templateId;
    const count = row?.deviceCount;
    if (typeof id === 'string') {
      map.set(id, Number(count ?? 0));
    }
  });
  return map;
}

/** One read of the page: its parsed answer, or why there is none. A null failure is an ended session. */
type Read<T> = { ok: true; value: T } | { ok: false; status?: number; error: LoadError | null };

async function read<T>(url: string, parse: (payload: unknown) => T): Promise<Read<T>> {
  try {
    const response = await fetchWithAuth(url);
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) return { ok: false, status: response.status, error: loadErrorFromStatus(response.status, payload) };
    return { ok: true, value: parse(payload) };
  } catch (err) {
    return { ok: false, error: loadErrorFromThrown(err) };
  }
}

function parseTemplates(payload: unknown): Record<string, unknown>[] {
  const root = asRecord(payload);
  const rows = root?.data ?? root?.templates;
  if (!Array.isArray(rows)) throw new Error('No list in the answer of /snmp/templates');
  return rows.map(asRecord).filter((row): row is Record<string, unknown> => row !== null);
}

function scrollToEditor() {
  const editor = document.getElementById('snmp-template-editor');
  if (editor) scrollWithinNearest(editor, { block: 'start', behavior: 'smooth' });
}

export default function SNMPTemplateList({
  selectedTemplateId,
  onSelectTemplate,
  onCreateTemplate,
  onTemplateDeleted,
  refreshToken = 0
}: Props = {}) {
  const { t } = useTranslation(['common', 'networkAssets']);
  const { currentOrgId } = useOrgStore();
  const { can } = usePermissions();
  const mayWrite = can('devices', 'write');
  // Null until a read of the templates answered.
  const [templates, setTemplates] = useState<TemplateRow[] | null>(null);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [usageError, setUsageError] = useState<LoadError | null>(null);
  const deleteHeldId = useId();
  // Without the usage the delete waits: it was not read, or it is counted for one organization and none is chosen.
  const [usageHint, deleteHeld] = currentOrgId
    ? [t('longTail.snmp.SNMPTemplateList.usageUnknown'), t('longTail.snmp.SNMPTemplateList.deleteHeld')]
    : [t('networkAssets:pages.chooseOrgForUse'), t('networkAssets:pages.useUnknown')];
  const readSeq = useRef(0);
  const [error, setError] = useState<string>();
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<TemplateRow | null>(null);

  const rowsOrg = useRef(currentOrgId);

  const live = useLive();
  const fetchTemplates = useCallback(async () => {
    if (!live.current) return;
    const seq = ++readSeq.current;
    // The usage is counted per organization: another organization's numbers do not stand in.
    if (rowsOrg.current !== currentOrgId) {
      rowsOrg.current = currentOrgId;
      setTemplates(null);
    }
    setLoadError(null);
    setUsageError(null);

    const [rows, usage] = await Promise.all([
      read('/snmp/templates', parseTemplates),
      currentOrgId ? read(`/snmp/dashboard?orgId=${encodeURIComponent(currentOrgId)}`, parseTemplateUsage) : null
    ]);
    if (seq !== readSeq.current) return;

    if ((!rows.ok && rows.status === 401) || (usage && !usage.ok && usage.status === 401)) {
      void navigateTo('/login', { replace: true });
      return;
    }

    const usageMap = usage?.ok ? usage.value : null;
    if (!rows.ok) {
      setLoadError(rows.error);
      // The rows stay, but not their old usage: it must not free a delete.
      setTemplates((prev) => prev && prev.map((row) => ({ ...row, usageCount: usageMap ? usageMap.get(row.id) ?? 0 : null })));
      return;
    }
    if (usage && !usage.ok) setUsageError(usage.error);
    setTemplates(rows.value.map((row) => normalizeTemplate(row, usageMap)).filter((row) => row.id));
  }, [currentOrgId, live]);

  useEffect(() => {
    void fetchTemplates();
  }, [fetchTemplates, refreshToken]);

  const handleSelectTemplate = useCallback((templateId: string) => {
    onSelectTemplate?.(templateId);
    scrollToEditor();
  }, [onSelectTemplate]);

  const handleCreateTemplate = useCallback(() => {
    if (onCreateTemplate) {
      onCreateTemplate();
    } else {
      onSelectTemplate?.('');
    }
    scrollToEditor();
  }, [onCreateTemplate, onSelectTemplate]);

  const handleDeleteTemplate = useCallback((template: TemplateRow) => {
    if (template.source === 'builtin') return;
    setDeleteTarget(template);
  }, []);

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget) return;

    setDeleteTarget(null);
    setDeletingId(deleteTarget.id);
    setError(undefined);
    try {
      const response = await fetchWithAuth(`/snmp/templates/${deleteTarget.id}`, { method: 'DELETE' });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        if (asRecord(payload)?.code === 'TEMPLATE_IN_USE') {
          // The usage in the list was old, or a device was added since.
          await fetchTemplates();
          setError(t('longTail.snmp.SNMPTemplateList.errors.templateInUse', { name: deleteTarget.name }));
          return;
        }
        const apiError = asRecord(payload)?.error;
        throw new Error(typeof apiError === 'string' ? apiError : t('longTail.snmp.SNMPTemplateList.errors.deleteTemplate'));
      }
      await fetchTemplates();
      showToast({ message: t('longTail.snmp.SNMPTemplateList.toasts.templateDeleted', { name: deleteTarget.name }), type: 'success' });
      onTemplateDeleted?.(deleteTarget.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('longTail.snmp.SNMPTemplateList.errors.deleteTemplate'));
    } finally {
      setDeletingId(null);
    }
  }, [deleteTarget, fetchTemplates, onTemplateDeleted, t]);

  const sortedTemplates = useMemo(
    () => [...(templates ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    [templates]
  );

  const renderName = (template: TemplateRow) => (
    <div className="flex items-center gap-2">
      <span className="font-medium">{template.name}</span>
      {template.source === 'builtin' && (
        <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
          {t('longTail.snmp.SNMPTemplateList.builtIn')}
        </span>
      )}
    </div>
  );

  const renderUsage = (template: TemplateRow) => (
    <span className="inline-flex items-center gap-1 text-sm text-muted-foreground">
      <Layers className="h-3 w-3" />
      {template.usageCount ?? <MissingValue reason="unknown" hint={usageHint} />}
    </span>
  );

  const renderActions = (template: TemplateRow) => (
    <>
      <button
        type="button"
        onClick={() => handleSelectTemplate(template.id)}
        className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs"
      >
        {/* A built-in template cannot be changed: it opens to be read. */}
        {mayWrite && template.source === 'custom'
          ? <><Pencil className="h-3 w-3" /> {t('common:actions.edit')}</>
          : <><Eye className="h-3 w-3" /> {t('common:actions.view')}</>}
      </button>
      {mayWrite && template.source === 'custom' && (
        <button
          type="button"
          disabled={deletingId === template.id || template.usageCount === null}
          // The usage tells whether the template can go, so without it the delete waits.
          title={template.usageCount === null ? deleteHeld : undefined}
          aria-describedby={template.usageCount === null ? deleteHeldId : undefined}
          onClick={() => {
            void handleDeleteTemplate(template);
          }}
          className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs text-red-600 disabled:opacity-50"
        >
          {deletingId === template.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
          {t('common:actions.delete')}
        </button>
      )}
    </>
  );

  return (
    <>
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold">{t('longTail.snmp.SNMPTemplateList.title')}</h2>
          {templates && (
            <p className="text-sm text-muted-foreground">{t('longTail.snmp.SNMPTemplateList.templatesAvailable', { count: sortedTemplates.length })}</p>
          )}
        </div>
        {mayWrite && (
          <button
            type="button"
            onClick={handleCreateTemplate}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-xs"
          >
            <PlusCircle className="h-4 w-4" />
            {t('longTail.snmp.SNMPTemplateList.addTemplate')}
          </button>
        )}
      </div>

      {error && (
        <div className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      <StateRegion label={t('longTail.snmp.SNMPTemplateList.title')} className="mt-6 space-y-4">
      {loadError && (
        <LoadErrorState
          error={loadError}
          onRetry={() => void fetchTemplates()}
          title={t('longTail.snmp.SNMPTemplateList.errors.loadTemplates')}
          testId="snmp-templates-load-error"
        />
      )}
      {templates && usageError && (
        <LoadErrorState
          error={usageError}
          onRetry={() => void fetchTemplates()}
          title={t('longTail.snmp.SNMPTemplateList.errors.loadUsage')}
          size="sm"
          testId="snmp-templates-usage-error"
        />
      )}
      {templates?.some((template) => template.usageCount === null) && (
        <p id={deleteHeldId} className="sr-only">{deleteHeld}</p>
      )}
      {!templates && !loadError && (
        <LoadingState layout="rows" columns={6} label={t('longTail.snmp.SNMPTemplateList.loading')} testId="snmp-templates-loading" />
      )}
      {templates && (
      <ResponsiveTable
        table={
          <table className="w-full text-sm">
            <thead className="bg-muted/40">
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-3">{t('common:labels.name')}</th>
                <th className="px-4 py-3">{t('longTail.snmp.SNMPTemplateList.vendor')}</th>
                <th className="px-4 py-3">{t('longTail.snmp.SNMPTemplateList.deviceType')}</th>
                <th className="px-4 py-3">{t('longTail.snmp.SNMPTemplateList.oidCount')}</th>
                <th className="px-4 py-3">{t('longTail.snmp.SNMPTemplateList.usage')}</th>
                <th className="px-4 py-3 text-right">{t('common:labels.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {sortedTemplates.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-sm text-muted-foreground">
                    {t('longTail.snmp.SNMPTemplateList.empty')}
                  </td>
                </tr>
              ) : (
                sortedTemplates.map((template) => (
                  <tr key={template.id} className={`bg-background ${selectedTemplateId === template.id ? 'bg-muted/30' : ''}`}>
                    <td className="px-4 py-3">{renderName(template)}</td>
                    <td className="px-4 py-3 text-muted-foreground">{template.vendor || '—'}</td>
                    <td className="px-4 py-3">{template.deviceType || '—'}</td>
                    <td className="px-4 py-3">{template.oidCount}</td>
                    <td className="px-4 py-3">{renderUsage(template)}</td>
                    <td className="px-4 py-3">
                      <div className="flex justify-end gap-2">{renderActions(template)}</div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        }
        cards={
          sortedTemplates.length === 0 ? (
            <DataCard>
              <span className="text-sm text-muted-foreground">{t('longTail.snmp.SNMPTemplateList.empty')}</span>
            </DataCard>
          ) : (
            sortedTemplates.map((template) => (
              <DataCard
                key={template.id}
                className={selectedTemplateId === template.id ? 'bg-muted/30' : undefined}
              >
                <div className="mb-3">{renderName(template)}</div>
                <div className="space-y-2">
                  <CardField label={t('longTail.snmp.SNMPTemplateList.vendor')}>
                    <span className="text-muted-foreground">{template.vendor || '—'}</span>
                  </CardField>
                  <CardField label={t('longTail.snmp.SNMPTemplateList.deviceType')}>{template.deviceType || '—'}</CardField>
                  <CardField label={t('longTail.snmp.SNMPTemplateList.oidCount')}>{template.oidCount}</CardField>
                  <CardField label={t('longTail.snmp.SNMPTemplateList.usage')}>{renderUsage(template)}</CardField>
                </div>
                <CardActions className="flex flex-wrap justify-end gap-2">
                  {renderActions(template)}
                </CardActions>
              </DataCard>
            ))
          )
        }
      />
      )}
      </StateRegion>
    </div>
    <ConfirmDialog
      open={deleteTarget !== null}
      onClose={() => setDeleteTarget(null)}
      onConfirm={handleConfirmDelete}
      title={t('longTail.snmp.SNMPTemplateList.deleteDialog.title')}
      message={t('longTail.snmp.SNMPTemplateList.deleteDialog.message', { name: deleteTarget?.name })}
      confirmLabel={t('longTail.snmp.SNMPTemplateList.deleteDialog.confirmLabel')}
      variant="destructive"
      isLoading={deletingId !== null}
    />
    </>
  );
}
