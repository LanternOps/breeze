import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Loader2, PlusCircle, Trash2, CheckCircle2, Layers, Search, Copy, AlertCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { throwIfNotOk } from '@/lib/httpError';
import { friendlyFetchError } from '@/lib/utils';
import { asList } from '@/lib/asList';
import { useStableT } from '@/lib/i18n/useStableT';
import { usePermissions } from '@/lib/permissions';
import { handleActionError, runAction } from '@/lib/runAction';
import { useNewRecordOrg } from '../../hooks/useNewRecordOrg';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { NewRecordOrgField } from '../shared/NewRecordOrgField';
import { useUnsavedGuard } from '../settings/partnerSettings/useUnsavedGuard';

type OidRow = {
  id: string;
  oid: string;
  name: string;
  /** '' when none is stored. */
  type: string;
  description: string;
  /** The type it came with, to offer beside the usual ones. */
  storedType?: string;
  /** What is stored beside the fields of the form (label, unit, mode, cadence, ...). A save replaces the whole list, so it goes back as it came. */
  stored?: Record<string, unknown>;
};

type Template = {
  id: string;
  name: string;
  vendor: string;
  deviceType: string;
  description: string;
  builtIn: boolean;
  oids: OidRow[];
};

type OidLookupResult = {
  oid: string;
  name: string;
  type: string;
  description: string;
  source?: string;
};

type OidValidationResult = {
  id?: string;
  oid: string;
  valid: boolean;
  errors?: string[];
  warnings?: string[];
};

type Props = {
  selectedTemplateId?: string;
  refreshToken?: number;
  onTemplateSaved?: (templateId: string) => void;
  /** The template that is open changed in here, or stayed open against the owner's choice. '' is a new one. */
  onSelectTemplate?: (templateId: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
};

/** What the form holds, to tell whether it was changed. */
const formOf = (template: Pick<Template, 'name' | 'vendor' | 'deviceType' | 'description' | 'oids'>) =>
  JSON.stringify([template.name, template.vendor, template.deviceType, template.description, template.oids]);

const EMPTY_TEMPLATE: Template = { id: '', name: '', vendor: '', deviceType: '', description: '', builtIn: false, oids: [] };
const OID_PAGE = 25;

const OID_TYPES = [
  ['Gauge', 'longTail.snmp.SNMPTemplateEditor.oidTypes.gauge'],
  ['Counter64', 'longTail.snmp.SNMPTemplateEditor.oidTypes.counter64'],
  ['TimeTicks', 'longTail.snmp.SNMPTemplateEditor.oidTypes.timeTicks'],
  ['Integer', 'longTail.snmp.SNMPTemplateEditor.oidTypes.integer'],
  ['OctetString', 'longTail.snmp.SNMPTemplateEditor.oidTypes.octetString'],
] as const;
const isUsualType = (type: string) => OID_TYPES.some(([value]) => value === type);

/** The keys that `normalizeOid` reads into the form. */
const FORM_KEYS: ReadonlySet<string> = new Set(['id', 'oid', 'objectId', 'name', 'metricName', 'type', 'dataType', 'description']);

function normalizeOid(raw: Record<string, unknown>, index: number): OidRow {
  const type = String(raw.type ?? raw.dataType ?? '');
  return {
    id: String(raw.id ?? `oid-${index}`),
    oid: String(raw.oid ?? raw.objectId ?? ''),
    name: String(raw.name ?? raw.metricName ?? ''),
    type,
    description: String(raw.description ?? ''),
    storedType: type,
    // The API takes a field that is left out, not one that is null.
    stored: Object.fromEntries(Object.entries(raw).filter(([key, value]) => !FORM_KEYS.has(key) && value !== null))
  };
}

function normalizeTemplate(raw: Record<string, unknown>): Template {
  const oidsRaw = raw.oids ?? raw.metrics ?? [];
  const oids = Array.isArray(oidsRaw)
    ? oidsRaw.map((o: Record<string, unknown>, i: number) => normalizeOid(o, i))
    : [];

  return {
    id: String(raw.id ?? ''),
    name: String(raw.name ?? ''),
    vendor: String(raw.vendor ?? ''),
    deviceType: String(raw.deviceType ?? raw.deviceClass ?? raw.type ?? ''),
    description: String(raw.description ?? ''),
    builtIn: String(raw.source ?? '').toLowerCase() === 'builtin',
    oids
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function parseOidLookup(payload: unknown): { results: OidLookupResult[]; total: number } {
  const root = asRecord(payload);
  const data = asRecord(root?.data);
  const rawResults = Array.isArray(data?.results)
    ? data.results
    : Array.isArray(root?.results)
      ? root.results
      : [];

  const results = rawResults
    .map((item) => {
      const row = asRecord(item);
      if (!row) return null;

      const oid = String(row.oid ?? '').trim();
      if (!oid) return null;

      return {
        oid,
        name: String(row.name ?? 'Unnamed OID'),
        type: String(row.type ?? 'Gauge'),
        description: String(row.description ?? ''),
        source: String(row.source ?? '')
      } as OidLookupResult;
    })
    .filter((item): item is OidLookupResult => item !== null);
  return { results, total: typeof data?.total === 'number' ? data.total : results.length };
}

function parseOidValidation(payload: unknown): OidValidationResult[] {
  const root = asRecord(payload);
  const data = asRecord(root?.data);
  const rawResults = Array.isArray(data?.results)
    ? data.results
    : Array.isArray(root?.results)
      ? root.results
      : [];

  return rawResults
    .map((item) => {
      const row = asRecord(item);
      if (!row) return null;

      return {
        id: row.id ? String(row.id) : undefined,
        oid: String(row.oid ?? ''),
        valid: Boolean(row.valid),
        errors: Array.isArray(row.errors) ? row.errors.map(error => String(error)) : [],
        warnings: Array.isArray(row.warnings) ? row.warnings.map(warning => String(warning)) : []
      } as OidValidationResult;
    })
    .filter((item): item is OidValidationResult => item !== null);
}

export default function SNMPTemplateEditor({ selectedTemplateId, refreshToken = 0, onTemplateSaved, onSelectTemplate, onDirtyChange }: Props = {}) {
  const { t } = useTranslation('common');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [failure, setError] = useState<unknown>();
  const error = failure === undefined ? undefined : friendlyFetchError(failure, t('longTail.snmp.SNMPTemplateEditor.errors.fetchTemplates'));
  const [templateId, setTemplateId] = useState<string>('');
  const [templates, setTemplates] = useState<Template[]>([]);

  const [name, setName] = useState('');
  const [vendor, setVendor] = useState('');
  const [deviceType, setDeviceType] = useState('');
  const [description, setDescription] = useState('');
  const [oids, setOids] = useState<OidRow[]>([]);
  const [oidQuery, setOidQuery] = useState('');
  const [oidSearchResults, setOidSearchResults] = useState<OidLookupResult[]>([]);
  const [oidSearchTotal, setOidSearchTotal] = useState(0);
  const [oidSearchLoading, setOidSearchLoading] = useState(false);
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [oidSearchFailure, setOidSearchError] = useState<unknown>();
  const oidSearchError = oidSearchFailure === undefined ? undefined : friendlyFetchError(oidSearchFailure, t('longTail.snmp.SNMPTemplateEditor.errors.loadOidBrowser'));
  const [validating, setValidating] = useState(false);
  const [oidValidationResults, setOidValidationResults] = useState<OidValidationResult[]>([]);

  // The template that the form was filled from. A copy of a built-in one counts as changed at once.
  const [opened, setOpened] = useState<Template>(EMPTY_TEMPLATE);
  const { can } = usePermissions();
  const mayWrite = can('devices', 'write');
  // A new template belongs to one organization, which the route takes from the body.
  const newOrg = useNewRecordOrg(false);
  const isNew = templateId === '';
  // Save was held because no organization is chosen.
  const [orgUnsetHeld, setOrgUnsetHeld] = useState(false);
  const orgRef = useRef<HTMLSelectElement>(null);
  const readOnly = !mayWrite || opened.builtIn;
  const dirty = !readOnly && formOf({ name, vendor, deviceType, description, oids }) !== formOf(opened);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useUnsavedGuard(dirty, t('longTail.snmp.SNMPTemplateEditor.unsaved.leave'));
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);
  /** The template asked for while the form holds unsaved changes. */
  const [asked, setAsked] = useState<string | null>(null);
  const fieldId = useId();

  const fillForm = useCallback((template: Template) => {
    setTemplateId(template.id);
    setName(template.name);
    setVendor(template.vendor);
    setDeviceType(template.deviceType);
    setDescription(template.description);
    setOids(template.oids);
    setOidValidationResults([]);
  }, []);

  const applyTemplate = useCallback((template: Template) => {
    fillForm(template);
    setOpened(template);
    setAsked(null);
    setError(undefined);
  }, [fillForm]);

  /** Opens a template ('' is a new one), or asks first when that would lose changes. */
  const openTemplate = useCallback((id: string, among: readonly Template[]) => {
    const template = id === '' ? EMPTY_TEMPLATE : among.find((entry) => entry.id === id);
    if (!template) return false;
    if (dirtyRef.current) setAsked(id);
    else applyTemplate(template);
    return true;
  }, [applyTemplate]);

  const choose = (id: string) => {
    if (openTemplate(id, templates) && !dirty) onSelectTemplate?.(id);
  };

  // Read on mount and after a change to the templates, not when another one is chosen.
  const selected = useRef(selectedTemplateId);
  selected.current = selectedTemplateId;
  const readSeq = useRef(0);
  const readEnded = useRef(false);
  const [readFailed, setReadFailed] = useState(false);
  const openId = useRef(templateId);
  openId.current = templateId;
  const select = useRef(onSelectTemplate);
  select.current = onSelectTemplate;
  const fetchTemplates = useCallback(async () => {
    const seq = ++readSeq.current;
    try {
      setError(undefined);
      setReadFailed(false);

      const response = await fetchWithAuth('/snmp/templates');

      throwIfNotOk(response);

      const payload = await response.json();
      if (seq !== readSeq.current) return;
      const rawTemplates = asList(payload, 'templates');
      const normalizedTemplates = Array.isArray(rawTemplates)
        ? rawTemplates.map((t: Record<string, unknown>) => normalizeTemplate(t))
        : [];

      setTemplates(normalizedTemplates);

      const chosen = selected.current ? normalizedTemplates.find((template) => template.id === selected.current) : undefined;
      // A read never replaces what the user is typing.
      if (dirtyRef.current) {
        if (openId.current && !normalizedTemplates.some((template) => template.id === openId.current)) {
          // Its template was deleted: what was typed becomes a new one.
          setOpened(EMPTY_TEMPLATE);
          setTemplateId('');
          select.current?.('');
        } else if (chosen && chosen.id !== openId.current) {
          setAsked(chosen.id);
        }
        return;
      }
      if (selected.current === '' || normalizedTemplates.length === 0) {
        applyTemplate(EMPTY_TEMPLATE);
        return;
      }
      applyTemplate(chosen ?? normalizedTemplates[0]);
      if (selected.current && !chosen) select.current?.(normalizedTemplates[0].id);
    } catch (err) {
      if (seq !== readSeq.current) return;
      setReadFailed(true);
      setError(err);
    } finally {
      if (seq === readSeq.current) {
        readEnded.current = true;
        setLoading(false);
      }
    }
  }, [applyTemplate, stableT]);

  useEffect(() => {
    void fetchTemplates();
  }, [fetchTemplates, refreshToken]);

  // The owner chose another template.
  const templatesRef = useRef(templates);
  templatesRef.current = templates;
  useEffect(() => {
    if (selectedTemplateId === undefined || selectedTemplateId === openId.current) return;
    // One that this read did not bring: read again. The first read is still to come, and opens it itself.
    if (!openTemplate(selectedTemplateId, templatesRef.current) && readEnded.current) void fetchTemplates();
  }, [selectedTemplateId, openTemplate, fetchTemplates]);

  const discardAndOpen = () => {
    const template = asked === '' ? EMPTY_TEMPLATE : templates.find((entry) => entry.id === asked);
    if (!template) return setAsked(null);
    applyTemplate(template);
    onSelectTemplate?.(template.id);
  };
  const keepEditing = () => {
    setAsked(null);
    onSelectTemplate?.(templateId);
  };

  const makeCopy = () => {
    setOpened(EMPTY_TEMPLATE);
    setTemplateId('');
    setName(t('longTail.snmp.SNMPTemplateEditor.copyName', { name: opened.name }));
    onSelectTemplate?.('');
  };

  const oidSeq = useRef(0);
  const fetchOidBrowserResults = useCallback(async (query: string) => {
    const seq = ++oidSeq.current;
    try {
      setOidSearchLoading(true);
      setOidSearchError(undefined);

      const params = new URLSearchParams();
      if (query.trim()) {
        params.set('query', query.trim());
      }
      params.set('limit', String(OID_PAGE));

      const response = await fetchWithAuth(`/snmp/oids/browse?${params.toString()}`);
      throwIfNotOk(response);

      const payload = await response.json();
      if (seq !== oidSeq.current) return;
      const found = parseOidLookup(payload);
      setOidSearchResults(found.results);
      setOidSearchTotal(found.total);
    } catch (err) {
      if (seq !== oidSeq.current) return;
      setOidSearchResults([]);
      setOidSearchError(err);
    } finally {
      if (seq === oidSeq.current) setOidSearchLoading(false);
    }
  }, [stableT]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void fetchOidBrowserResults(oidQuery);
    }, 250);

    return () => window.clearTimeout(timer);
  }, [fetchOidBrowserResults, oidQuery]);

  const updateOid = (id: string, field: 'oid' | 'name' | 'type' | 'description', value: string) => {
    setOidValidationResults(prev => prev.filter(result => result.id !== id));
    setOids(prev => prev.map(oid => (oid.id === id ? { ...oid, [field]: value } : oid)));
  };

  const addOid = () => {
    setOidValidationResults([]);
    setOids(prev => [
      ...prev,
      {
        id: `oid-new-${Date.now()}`,
        oid: '',
        name: '',
        type: 'Gauge',
        description: ''
      }
    ]);
  };

  const removeOid = (id: string) => {
    setOidValidationResults(prev => prev.filter(result => result.id !== id));
    setOids(prev => prev.filter(oid => oid.id !== id));
  };

  const copyOid = async (oid: string) => {
    try {
      await navigator.clipboard.writeText(oid);
    } catch {
      setError(t('longTail.snmp.SNMPTemplateEditor.errors.copyOid'));
    }
  };

  const addOidFromBrowser = (entry: OidLookupResult) => {
    setOidValidationResults([]);
    setOids((prev) => {
      const existing = prev.find((row) => row.oid.trim() === entry.oid.trim());
      if (existing) {
        return prev.map((row) => (
          row.id === existing.id
            ? {
                ...row,
                name: row.name || entry.name,
                type: row.type || entry.type,
                description: row.description || entry.description
              }
            : row
        ));
      }

      return [
        ...prev,
        {
          id: `oid-new-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          oid: entry.oid,
          name: entry.name,
          type: entry.type || 'Gauge',
          description: entry.description,
          storedType: entry.type || 'Gauge'
        }
      ];
    });
  };

  const handleSave = async () => {
    if (!name.trim()) {
      setError(t('longTail.snmp.SNMPTemplateEditor.errors.templateNameRequired'));
      return;
    }
    if (isNew && newOrg.orgId === null) {
      setOrgUnsetHeld(true);
      orgRef.current?.focus();
      return;
    }

    try {
      setSaving(true);
      setValidating(true);
      setError(undefined);
      setOidValidationResults([]);

      const oidPayload = oids
        .map((row) => ({
          id: row.id,
          oid: row.oid.trim(),
          name: row.name.trim(),
          type: row.type.trim() || undefined,
          description: row.description.trim(),
          stored: row.stored
        }))
        .filter((row) => row.oid.length > 0);

      if (oidPayload.length === 0) {
        throw new Error(t('longTail.snmp.SNMPTemplateEditor.errors.oidRequired'));
      }

      // runaction-exempt: checks the OIDs and changes nothing; the answer stands beside each row.
      const validationResponse = await fetchWithAuth('/snmp/oids/validate', {
        method: 'POST',
        body: JSON.stringify({ oids: oidPayload.map(({ stored: _stored, ...row }) => row) })
      });

      if (!validationResponse.ok) {
        throw new Error(t('longTail.snmp.SNMPTemplateEditor.errors.validateOids'));
      }

      const validationPayload = await validationResponse.json();
      const validationResults = parseOidValidation(validationPayload);
      setOidValidationResults(validationResults);

      const invalidResults = validationResults.filter((result) => !result.valid);
      if (invalidResults.length > 0) {
        const first = invalidResults[0];
        throw new Error(first.errors?.[0] ?? t('longTail.snmp.SNMPTemplateEditor.errors.oidValidationFailedFor', { oid: first.oid }));
      }

      const templatePayload = {
        name: name.trim(),
        vendor: vendor.trim(),
        deviceType: deviceType.trim(),
        description: description.trim(),
        oids: oidPayload.map(o => ({
          ...o.stored,
          oid: o.oid,
          name: o.name,
          type: o.type,
          description: o.description
        }))
      };

      const saveError = t('longTail.snmp.SNMPTemplateEditor.errors.saveTemplate');
      let savedTemplate: Template;
      try {
        savedTemplate = await runAction({
          request: () => (templateId
            ? fetchWithAuth(`/snmp/templates/${templateId}`, { method: 'PATCH', body: JSON.stringify(templatePayload) })
            : fetchWithAuth('/snmp/templates', { method: 'POST', body: JSON.stringify({ ...templatePayload, orgId: newOrg.orgId }) })),
          errorFallback: saveError,
          successMessage: t('longTail.snmp.SNMPTemplateEditor.saved', { name: templatePayload.name }),
          parseSuccess: (body) => normalizeTemplate(asRecord(asRecord(body)?.data) ?? asRecord(body) ?? {})
        });
      } catch (err) {
        handleActionError(err, saveError);
        return;
      }

      setTemplates(prev => (templateId
        ? prev.map(entry => (entry.id === templateId ? savedTemplate : entry))
        : [...prev, savedTemplate]));
      applyTemplate(savedTemplate);
      onTemplateSaved?.(savedTemplate.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('longTail.snmp.SNMPTemplateEditor.errors.saveTemplate'));
    } finally {
      setValidating(false);
      setSaving(false);
    }
  };

  const validationById = new Map(
    oidValidationResults
      .filter(result => result.id)
      .map(result => [result.id as string, result])
  );

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="text-center">
          <Loader2 className="mx-auto h-8 w-8 animate-spin text-muted-foreground" />
          <p className="mt-4 text-sm text-muted-foreground">{t('longTail.snmp.SNMPTemplateEditor.loading')}</p>
        </div>
      </div>
    );
  }

  return (
    <div id="snmp-template-editor" className="space-y-6">
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-12 w-12 items-center justify-center rounded-md bg-muted">
              <Layers className="h-6 w-6 text-muted-foreground" />
            </div>
            <div>
              <h2 className="text-xl font-semibold">{t('longTail.snmp.SNMPTemplateEditor.title')}</h2>
              <p className="text-sm text-muted-foreground">{t('longTail.snmp.SNMPTemplateEditor.description')}</p>
            </div>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {templates.length > 0 && (
              <select
                value={templateId}
                onChange={e => choose(e.target.value)}
                disabled={saving}
                aria-label={t('longTail.snmp.SNMPTemplateEditor.selectTemplate')}
                className="h-10 min-w-0 max-w-full rounded-md border bg-background px-3 text-sm"
              >
                <option value="">{t('longTail.snmp.SNMPTemplateEditor.selectTemplate')}</option>
                {templates.map(t => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            )}
            {mayWrite && (
              <button
                type="button"
                onClick={() => choose('')}
                disabled={saving}
                className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm hover:bg-muted"
              >
                <PlusCircle className="h-4 w-4" />
                {t('longTail.snmp.SNMPTemplateEditor.newTemplate')}
              </button>
            )}
          </div>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive-ink">
          {error}
          {readFailed && (
            <button type="button" onClick={() => void fetchTemplates()} className="ml-3 underline underline-offset-2">
              {t('common:actions.retry')}
            </button>
          )}
        </div>
      )}

      {readOnly && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/30 px-4 py-3 text-sm" data-testid="snmp-template-read-only">
          <span>{opened.builtIn ? t('longTail.snmp.SNMPTemplateEditor.builtInReadOnly') : t('longTail.snmp.SNMPTemplateEditor.readOnly')}</span>
          {mayWrite && (
            <button type="button" onClick={makeCopy} className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm hover:bg-muted">
              <Copy className="h-4 w-4" />
              {t('longTail.snmp.SNMPTemplateEditor.makeCopy')}
            </button>
          )}
        </div>
      )}

      {/* While it saves, nothing typed could reach the server any more: every control waits. */}
      <fieldset disabled={readOnly || saving} className="min-w-0 space-y-6">
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <h3 className="text-lg font-semibold">{t('longTail.snmp.SNMPTemplateEditor.templateDetails')}</h3>
        {isNew && !readOnly && newOrg.asks && (
          <div className="mt-4">
            <NewRecordOrgField
              org={newOrg}
              id="snmp-template-org"
              unsetMessage={orgUnsetHeld ? t('longTail.snmp.SNMPTemplateEditor.needsOrg') : null}
              selectRef={orgRef}
            />
          </div>
        )}
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor={`${fieldId}-name`} className="text-sm font-medium">{t('common:labels.name')}</label>
            <input
              id={`${fieldId}-name`}
              type="text"
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder={t('longTail.snmp.SNMPTemplateEditor.placeholders.name')}
              className="mt-2 w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label htmlFor={`${fieldId}-vendor`} className="text-sm font-medium">{t('longTail.snmp.SNMPTemplateEditor.vendor')}</label>
            <input
              id={`${fieldId}-vendor`}
              type="text"
              value={vendor}
              onChange={e => setVendor(e.target.value)}
              placeholder={t('longTail.snmp.SNMPTemplateEditor.placeholders.vendor')}
              className="mt-2 w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label htmlFor={`${fieldId}-deviceType`} className="text-sm font-medium">{t('longTail.snmp.SNMPTemplateEditor.deviceType')}</label>
            <input
              id={`${fieldId}-deviceType`}
              type="text"
              value={deviceType}
              onChange={e => setDeviceType(e.target.value)}
              placeholder={t('longTail.snmp.SNMPTemplateEditor.placeholders.deviceType')}
              className="mt-2 w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label htmlFor={`${fieldId}-description`} className="text-sm font-medium">{t('common:labels.description')}</label>
            <input
              id={`${fieldId}-description`}
              type="text"
              value={description}
              onChange={e => setDescription(e.target.value)}
              placeholder={t('longTail.snmp.SNMPTemplateEditor.placeholders.description')}
              className="mt-2 w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>
        </div>
      </div>

      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h3 className="text-lg font-semibold">{t('longTail.snmp.SNMPTemplateEditor.oidList')}</h3>
            <p className="text-sm text-muted-foreground">{t('longTail.snmp.SNMPTemplateEditor.oidListDescription')}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {!readOnly && (
              <button
                type="button"
                onClick={addOid}
                className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground"
              >
                <PlusCircle className="h-4 w-4" />
                {t('longTail.snmp.SNMPTemplateEditor.addOid')}
              </button>
            )}
          </div>
        </div>

        <div className="mt-4 space-y-4">
          {oids.length === 0 ? (
            <div className="py-8 text-center text-sm text-muted-foreground">
              {t('longTail.snmp.SNMPTemplateEditor.emptyOids')}
            </div>
          ) : (
            oids.map(row => {
              const validation = validationById.get(row.id);
              const hasValidationError = validation ? !validation.valid : false;
              const validationWarnings = validation?.warnings ?? [];

              return (
                <div
                  key={row.id}
                  className={`rounded-md border bg-background p-4 ${hasValidationError ? 'border-destructive/60' : ''}`}
                >
                  <div className="grid gap-3 md:grid-cols-4 2xl:grid-cols-2">
                    <div>
                      <label className="text-xs font-medium text-muted-foreground">{t('longTail.snmp.SNMPTemplateEditor.oid')}</label>
                      <input
                        type="text"
                        value={row.oid}
                        onChange={event => updateOid(row.id, 'oid', event.target.value)}
                        placeholder="1.3.6.1.2.1.1.3.0"
                        className="mt-2 w-full rounded-md border bg-background px-3 py-2 text-sm"
                      />
                    </div>
                    <div>
                      <label className="text-xs font-medium text-muted-foreground">{t('common:labels.name')}</label>
                      <input
                        type="text"
                        value={row.name}
                        onChange={event => updateOid(row.id, 'name', event.target.value)}
                        placeholder={t('longTail.snmp.SNMPTemplateEditor.placeholders.oidName')}
                        className="mt-2 w-full rounded-md border bg-background px-3 py-2 text-sm"
                      />
                    </div>
                    <div>
                      <label className="text-xs font-medium text-muted-foreground">{t('common:labels.type')}</label>
                      <select
                        value={row.type}
                        onChange={event => updateOid(row.id, 'type', event.target.value)}
                        aria-label={t('common:labels.type')}
                        className="mt-2 w-full rounded-md border bg-background px-3 py-2 text-sm"
                      >
                        {row.storedType !== undefined && !isUsualType(row.storedType) && (
                          <option value={row.storedType}>{row.storedType || '—'}</option>
                        )}
                        {OID_TYPES.map(([value, labelKey]) => (
                          <option key={value} value={value}>{t(/* i18n-dynamic */ labelKey)}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="text-xs font-medium text-muted-foreground">{t('common:labels.description')}</label>
                      <input
                        type="text"
                        value={row.description}
                        onChange={event => updateOid(row.id, 'description', event.target.value)}
                        placeholder={t('longTail.snmp.SNMPTemplateEditor.placeholders.oidDescription')}
                        className="mt-2 w-full rounded-md border bg-background px-3 py-2 text-sm"
                      />
                    </div>
                  </div>
                  <div className="mt-3 flex items-center justify-between">
                    {validation ? (
                      <div className={`flex items-center gap-2 text-xs ${validation.valid ? 'text-success-ink' : 'text-destructive'}`}>
                        {validation.valid ? (
                          <CheckCircle2 className="h-3 w-3 text-success-ink" />
                        ) : (
                          <AlertCircle className="h-3 w-3" />
                        )}
                        {validation.valid
                          ? (validationWarnings[0] ?? t('longTail.snmp.SNMPTemplateEditor.validated'))
                          : (validation.errors?.[0] ?? t('longTail.snmp.SNMPTemplateEditor.oidValidationFailed'))}
                      </div>
                    ) : readOnly ? null : (
                      <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <AlertCircle className="h-3 w-3" />
                        {t('longTail.snmp.SNMPTemplateEditor.notValidatedYet')}
                      </div>
                    )}
                    {!readOnly && (
                      <button
                        type="button"
                        onClick={() => removeOid(row.id)}
                        className="inline-flex items-center gap-1 text-xs text-destructive-ink"
                      >
                        <Trash2 className="h-3 w-3" />
                        {t('common:actions.remove')}
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
      </fieldset>

      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-lg font-semibold">{t('longTail.snmp.SNMPTemplateEditor.oidBrowser')}</h3>
            <p className="text-sm text-muted-foreground">{t('longTail.snmp.SNMPTemplateEditor.oidBrowserDescription')}</p>
          </div>
          <button
            type="button"
            onClick={() => void fetchOidBrowserResults(oidQuery)}
            className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm hover:bg-muted"
          >
            {t('common:actions.refresh')}
          </button>
        </div>
        <div className="mt-4">
          <label className="text-xs font-medium text-muted-foreground">{t('longTail.snmp.SNMPTemplateEditor.searchByOidOrName')}</label>
          <div className="mt-2 flex items-center rounded-md border bg-background px-3">
            <Search className="h-4 w-4 text-muted-foreground" />
            <input
              type="search"
              value={oidQuery}
              onChange={event => setOidQuery(event.target.value)}
              placeholder={t('longTail.snmp.SNMPTemplateEditor.placeholders.oidSearch')}
              className="h-10 w-full bg-transparent px-2 text-sm outline-hidden"
            />
          </div>
        </div>
        {oidSearchError && (
          <div className="mt-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive-ink">
            {oidSearchError}
          </div>
        )}
        <div className="mt-4 max-h-72 space-y-2 overflow-y-auto">
          {oidSearchLoading ? (
            <div className="flex items-center gap-2 rounded-md border border-dashed bg-muted/30 px-3 py-4 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              {t('longTail.snmp.SNMPTemplateEditor.loadingOidBrowser')}
            </div>
          ) : oidSearchResults.length === 0 ? (
            <div className="rounded-md border border-dashed bg-muted/30 px-3 py-4 text-sm text-muted-foreground">
              {t('longTail.snmp.SNMPTemplateEditor.noMatchingOids')}
            </div>
          ) : (
            oidSearchResults.map(result => (
              <div key={`${result.oid}-${result.name}`} className="rounded-md border bg-background px-3 py-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="break-words text-sm font-medium text-foreground">{result.name}</p>
                    <p className="break-all font-mono text-xs text-muted-foreground">{result.oid}</p>
                    <p className="mt-1 text-xs text-muted-foreground">{result.description || t('longTail.snmp.SNMPTemplateEditor.noDescriptionProvided')}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void copyOid(result.oid)}
                      className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted"
                    >
                      <Copy className="h-3 w-3" />
                      {t('common:actions.copy')}
                    </button>
                    {!readOnly && (
                      <button
                        type="button"
                        onClick={() => addOidFromBrowser(result)}
                        disabled={saving}
                        className="inline-flex items-center gap-1 rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground"
                      >
                        <PlusCircle className="h-3 w-3" />
                        {t('common:actions.add')}
                      </button>
                    )}
                  </div>
                </div>
                <div className="mt-2 flex items-center gap-2 chart-legend-xs text-muted-foreground">
                  <span className="rounded-full border bg-muted px-2 py-0.5">{result.type}</span>
                  {result.source && <span className="rounded-full border bg-muted px-2 py-0.5">{result.source}</span>}
                </div>
              </div>
            ))
          )}
        </div>
        {!oidSearchLoading && oidSearchTotal > oidSearchResults.length && (
          <p className="mt-3 text-xs text-muted-foreground" data-testid="snmp-oid-browser-more">
            {t('longTail.snmp.SNMPTemplateEditor.oidBrowserMore', { shown: oidSearchResults.length, count: oidSearchTotal })}
          </p>
        )}
      </div>

      {!readOnly && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={handleSave}
            disabled={saving || validating}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {saving || validating ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                {validating ? t('longTail.snmp.SNMPTemplateEditor.validatingOids') : t('longTail.snmp.SNMPTemplateEditor.saving')}
              </>
            ) : (
              t('longTail.snmp.SNMPTemplateEditor.saveTemplate')
            )}
          </button>
        </div>
      )}

      <ConfirmDialog
        open={asked !== null}
        onClose={keepEditing}
        onConfirm={discardAndOpen}
        title={t('longTail.snmp.SNMPTemplateEditor.unsaved.title')}
        message={name.trim() ? t('longTail.snmp.SNMPTemplateEditor.unsaved.message', { name: name.trim() }) : t('longTail.snmp.SNMPTemplateEditor.unsaved.messageNew')}
        confirmLabel={t('longTail.snmp.SNMPTemplateEditor.unsaved.discard')}
        cancelLabel={t('longTail.snmp.SNMPTemplateEditor.unsaved.keep')}
        variant="warning"
        confirmDisabled={saving}
      />
    </div>
  );
}
