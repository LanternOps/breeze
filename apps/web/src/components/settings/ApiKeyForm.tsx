import { i18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import { formatNumber } from '@/lib/i18n/format';
import { endOfLocalDayIso, localDateInputValue } from '@/lib/localDate';
import type { McpGrantableDomain, McpToolListMode } from '@breeze/shared';
import { Dialog } from '../shared/Dialog';
import { STATUS_CHIP } from './statusChip';
import { useDiscardGuard } from './useDiscardGuard';
import McpDomainPicker, { isMcpDomainSelectionValid } from '../shared/McpDomainPicker';
import McpToolListModeField from '../shared/McpToolListModeField';
import { HELD_BUTTON, heldBy, LostAnswerFields, LostAnswerNotice } from '../shared/LostAnswerNotice';
import type { LostAnswer } from '@/lib/useLostAnswer';

export type ApiKeyScope = {
  id: string;
  labelKey: string;
  descriptionKey: string;
  adminOnly?: boolean;
};

/**
 * The scopes that open something: `ai:*` the MCP server, `devices:*` the custom
 * field values of devices. The API accepts other names too. Two of them open
 * something and are given on purpose through the API only: `ai:execute_admin`
 * and `devices:execute`; keys made before may carry others that open nothing.
 */
export const API_KEY_SCOPES: ApiKeyScope[] = [
  { id: 'devices:read', labelKey: 'apiKeyForm.devicesRead', descriptionKey: 'apiKeyForm.readCustomFieldValues' },
  { id: 'devices:write', labelKey: 'apiKeyForm.devicesWrite', descriptionKey: 'apiKeyForm.writeCustomFieldValues' },
  { id: 'ai:read', labelKey: 'apiKeyForm.aIRead', descriptionKey: 'apiKeyForm.queryDevicesAlertsAndMetricsViaAIMCP' },
  { id: 'ai:write', labelKey: 'apiKeyForm.aIWrite', descriptionKey: 'apiKeyForm.createAutomationsAndManageAlertsViaAIMCP' },
  { id: 'ai:execute', labelKey: 'apiKeyForm.aIExecute', descriptionKey: 'apiKeyForm.executeCommandsAndScriptsViaAIMCP', adminOnly: true }
];

/** What can be wrong, in the order of the form, and the field that is then in focus. */
const FIELD_IDS = {
  name: 'api-key-name',
  orgId: 'api-key-org',
  expiresAt: 'api-key-expires-at',
  rateLimit: 'api-key-rate-limit',
  scopes: 'api-key-scopes',
} as const;
type Field = keyof typeof FIELD_IDS;
const FIELDS = Object.keys(FIELD_IDS) as Field[];
const errorId = (field: Field) => `${FIELD_IDS[field]}-error`;

/** What the API stores for a key that is made without a rate limit. */
const DEFAULT_RATE_LIMIT = 1000;

export type ApiKeyFormValues = {
  name: string;
  expiresAt: string | null;
  rateLimit: number | null;
  scopes: string[];
  /** MCP tool areas (B-W02 #6156). `null` = every tool; always `null` unless an `ai:*` scope is checked. */
  mcpDomains: McpGrantableDomain[] | null;
  /** MCP tool list mode (#12429). `null` = inherit; absent unless an `ai:*` scope is checked. */
  mcpToolListMode?: McpToolListMode | null;
  /** Target org, set by the in-form selector when no org context is active. */
  orgId?: string;
};

type ApiKeyFormProps = {
  isOpen: boolean;
  onSubmit: (values: ApiKeyFormValues) => Promise<void>;
  onCancel: () => void;
  loading?: boolean;
  /** A save got no answer: says what is known, above the buttons. */
  lost?: LostAnswer;
  title?: string;
  description?: string;
  initialValues?: Partial<ApiKeyFormValues>;
  isAdmin?: boolean;
  /** What a key with no mode of its own is shown (#12429). */
  mcpToolListDefault?: McpToolListMode;
  /** When set, the form requires picking a target org (fleet view: no org
   * context to inherit — keys are org-scoped objects). */
  organizations?: Array<{ id: string; name: string }>;
};

type CreatedKeyModalProps = {
  isOpen: boolean;
  apiKey: string;
  /** The name of the key that was rotated; without it the key is a new one. */
  rotatedName?: string;
  onClose: () => void;
};

/** Mounted only while open, so that nothing about a key outlives its window. */
export function CreatedKeyModal({ isOpen, ...window }: CreatedKeyModalProps) {
  return isOpen ? <CreatedKeyWindow {...window} /> : null;
}

function CreatedKeyWindow({ apiKey, rotatedName, onClose }: Omit<CreatedKeyModalProps, 'isOpen'>) {
  const [copied, setCopied] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const keyRef = useRef<HTMLInputElement>(null);
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: copiedKey !== apiKey,
    onClose,
    question: {
      title: i18n.t('settings:apiKeyForm.closeWithoutCopying'),
      message: i18n.t('settings:apiKeyForm.thisKeyWillOnlyBeShownOncePleaseCopyAndStoreItSecurely'),
      confirmLabel: i18n.t('common:actions.close'),
    },
  });

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(apiKey);
      setCopyFailed(false);
      setCopied(true);
      setCopiedKey(apiKey);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // No clipboard, or it was refused: leave the key selected, to copy by hand.
      setCopied(false);
      setCopyFailed(true);
      keyRef.current?.select();
    }
  };

  const title = rotatedName ? i18n.t('settings:apiKeyForm.aPIKeyRotated') : i18n.t('settings:apiKeyForm.aPIKeyCreated');

  return (
    <>
      <Dialog
        open
        onClose={requestClose}
        title={title}
        labelledBy="api-key-created-title"
        dismissOnBackdrop={false}
        className="p-6"
      >
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-success/15">
            <svg
              className="h-5 w-5 text-success-ink"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
            </svg>
          </div>
          <div className="flex-1">
            <h2 id="api-key-created-title" className="text-lg font-semibold">{title}</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {rotatedName
                ? i18n.t('settings:apiKeyForm.keyHasANewValue', { name: rotatedName })
                : i18n.t('settings:apiKeyForm.yourNewAPIKeyHasBeenCreatedSuccessfully')}</p>
          </div>
        </div>

        <div className="mt-6 rounded-md border border-warning/40 bg-warning/10 p-4">
          <div className="flex items-start gap-2">
            <svg
              className="mt-0.5 h-4 w-4 shrink-0 text-warning-ink"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
              />
            </svg>
            <p className="text-sm font-medium text-warning-ink">
              {i18n.t('settings:apiKeyForm.thisKeyWillOnlyBeShownOncePleaseCopyAndStoreItSecurely')}</p>
          </div>
        </div>

        <div className="mt-4">
          <label htmlFor="api-key-value" className="text-sm font-medium">
            {i18n.t('settings:apiKeyForm.yourAPIKey')}</label>
          <div className="mt-2 flex gap-2">
            <input
              ref={keyRef}
              id="api-key-value"
              type="text"
              value={apiKey}
              readOnly
              className="h-10 flex-1 rounded-md border bg-muted px-3 font-mono text-sm"
            />
            <button
              type="button"
              onClick={handleCopy}
              className={cn(
                'inline-flex h-10 items-center justify-center gap-2 rounded-md px-4 text-sm font-medium transition',
                copied
                  ? STATUS_CHIP.success
                  : 'bg-primary text-primary-foreground hover:opacity-90'
              )}
            >
              {copied ? (
                <>
                  <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                  </svg>
                  {i18n.t('settings:apiKeyForm.copied')}</>
              ) : (
                <>
                  <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"
                    />
                  </svg>
                  {i18n.t('settings:apiKeyForm.copy')}</>
              )}
            </button>
          </div>
          {copyFailed && (
            <p role="alert" className="mt-2 text-sm text-destructive">{i18n.t('settings:apiKeyForm.copyFailed')}</p>
          )}
        </div>

        <div className="mt-6 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
          >
            {i18n.t('settings:apiKeyForm.done')}</button>
        </div>
      </Dialog>
      {discardDialog}
    </>
  );
}

export default function ApiKeyForm({
  isOpen,
  onSubmit,
  onCancel,
  loading = false,
  lost,
  title: givenTitle,
  description: givenDescription,
  initialValues,
  isAdmin = false,
  mcpToolListDefault = 'full',
  organizations
}: ApiKeyFormProps) {
  const { t } = useTranslation('settings');
  const { t: tc } = useTranslation('common');
  const title = givenTitle ?? t('apiKeysPage.createAPIKey');
  const description = givenDescription ?? t('apiKeysPage.createANewAPIKeyWithSpecificPermissions');
  const [name, setName] = useState(initialValues?.name ?? '');
  const [expiresAt, setExpiresAt] = useState(initialValues?.expiresAt ?? '');
  const [neverExpires, setNeverExpires] = useState(!initialValues?.expiresAt);
  const [rateLimit, setRateLimit] = useState<string>(
    initialValues?.rateLimit?.toString() ?? ''
  );
  const [scopes, setScopes] = useState<string[]>(initialValues?.scopes ?? []);
  const [mcpDomains, setMcpDomains] = useState<McpGrantableDomain[] | null>(initialValues?.mcpDomains ?? null);
  const [mcpToolListMode, setMcpToolListMode] = useState<McpToolListMode | null>(initialValues?.mcpToolListMode ?? null);
  const [orgId, setOrgId] = useState(initialValues?.orgId ?? '');
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  // Counts the refusals, so that the focus moves at every press.
  const [refusals, setRefusals] = useState(0);
  const formRef = useRef<HTMLFormElement>(null);
  const rateLimitRef = useRef<HTMLInputElement>(null);
  const latestErrors = useRef(errors);
  latestErrors.current = errors;
  useEffect(() => {
    const first = FIELDS.find((field) => latestErrors.current[field]);
    if (refusals === 0 || !first) return;
    const target = formRef.current?.querySelector<HTMLElement>(`#${FIELD_IDS[first]}`);
    (first === 'scopes' ? target?.querySelector<HTMLElement>('input:not(:disabled)') : target)?.focus();
  }, [refusals]);
  /** A change answers the reason that stands at its field. */
  const answered = (field: Field) =>
    setErrors(({ [field]: gone, ...rest }) => rest);
  /** Ties the reason to its field; `hint` is the text that is always there. */
  const refusal = (field: Field, hint?: string) => ({
    'aria-invalid': errors[field] ? true : undefined,
    'aria-describedby': [errors[field] && errorId(field), hint].filter(Boolean).join(' ') || undefined,
  });
  const reason = (field: Field) =>
    errors[field] && <p id={errorId(field)} role="alert" className="text-xs text-destructive">{errors[field]}</p>;
  const draft = JSON.stringify([name, expiresAt, neverExpires, rateLimit, [...scopes].sort(), mcpDomains, mcpToolListMode, orgId]);
  const [initialDraft] = useState(draft);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: draft !== initialDraft, busy: loading, onClose: onCancel });
  const needsOrgPick = !!organizations && organizations.length > 0;
  // Tool domains only mean something for the AI/MCP interface, so the picker
  // (and a non-null selection) exists only while an `ai:*` scope is checked.
  const hasAiScope = scopes.some(s => s.startsWith('ai:'));
  const mcpDomainsValid = !hasAiScope || isMcpDomainSelectionValid(mcpDomains);

  const handleScopeToggle = (scopeId: string) => {
    answered('scopes');
    setScopes(prev =>
      prev.includes(scopeId) ? prev.filter(s => s !== scopeId) : [...prev, scopeId]
    );
  };

  const handleSelectAll = () => {
    const availableScopes = API_KEY_SCOPES.filter(scope => !scope.adminOnly || isAdmin);
    answered('scopes');
    setScopes(availableScopes.map(s => s.id));
  };

  const handleClearAll = () => {
    setScopes([]);
  };

  const validate = (): boolean => {
    const newErrors: Partial<Record<Field, string>> = {};

    if (!name.trim()) {
      newErrors.name = t('apiKeyForm.errors.nameRequired');
    } else if (name.length > 100) {
      newErrors.name = t('apiKeyForm.errors.nameTooLong');
    }

    if (!neverExpires) {
      if (!expiresAt) {
        newErrors.expiresAt = t('apiKeyForm.errors.expirationRequired');
      } else {
        // Sent as the end of the picked day in the user's timezone (#9654).
        const iso = endOfLocalDayIso(expiresAt);
        if (!iso) {
          newErrors.expiresAt = t('apiKeyForm.errors.expirationInvalid');
        } else if (new Date(iso).getTime() <= Date.now()) {
          newErrors.expiresAt = t('apiKeyForm.errors.expirationPast');
        }
      }
    }

    // Text that is no number reads as empty, which would stand for the default.
    if (rateLimitRef.current?.validity.badInput || (rateLimit && !Number.isInteger(Number(rateLimit)))) {
      newErrors.rateLimit = t('apiKeyForm.errors.rateLimitWhole');
    } else if (rateLimit && (isNaN(Number(rateLimit)) || Number(rateLimit) < 1)) {
      newErrors.rateLimit = t('apiKeyForm.errors.rateLimitInvalid');
    }

    if (scopes.length === 0) {
      newErrors.scopes = t('apiKeyForm.errors.scopesRequired');
    }

    if (needsOrgPick && !orgId) {
      newErrors.orgId = t('apiKeyForm.organizationRequired');
    }

    setErrors(newErrors);
    if (Object.keys(newErrors).length === 0) return true;
    setRefusals(count => count + 1);
    return false;
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();

    if (lost?.waiting || !validate() || !mcpDomainsValid) return;

    await onSubmit({
      name: name.trim(),
      // validate() guarantees a parseable date here when a date is required.
      expiresAt: neverExpires ? null : endOfLocalDayIso(expiresAt),
      rateLimit: rateLimit ? Number(rateLimit) : null,
      scopes,
      mcpDomains: hasAiScope ? mcpDomains : null,
      ...(hasAiScope ? { mcpToolListMode } : {}),
      ...(needsOrgPick ? { orgId } : {})
    });
  };

  if (!isOpen) return null;

  return (
    <>
      <Dialog
        open
        onClose={requestClose}
        title={title}
        labelledBy="api-key-form-title"
        alignTop
        dismissOnBackdrop={false}
        className="my-auto p-6"
      >
        <div className="space-y-1">
          <h2 id="api-key-form-title" className="text-lg font-semibold">{title}</h2>
          <p className="text-sm text-muted-foreground">{description}</p>
        </div>

        {/* noValidate: the browser would name its own reasons first, in its own order. */}
        <form ref={formRef} noValidate onSubmit={handleSubmit} className="mt-6 space-y-5">
          <LostAnswerFields lost={lost} content={() => draft} noticeId="api-key-form-lost" className="space-y-5">
          {/* Name */}
          <div className="space-y-2">
            <label htmlFor="api-key-name" className="text-sm font-medium">
              {t('apiKeyForm.name')}<span className="text-destructive">*</span>
            </label>
            <input
              id="api-key-name"
              type="text"
              value={name}
              onChange={e => { answered('name'); setName(e.target.value); }}
              {...refusal('name')}
              placeholder={t('apiKeyForm.myAPIKey')}
              className={cn(
                'h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring',
                errors.name && 'border-destructive focus:ring-destructive'
              )}
            />
            {reason('name')}
          </div>

          {/* Target organization — API keys are org-scoped; in fleet view there
              is no org context to inherit, so the form asks instead of failing
              after submit. */}
          {needsOrgPick && (
            <div className="space-y-2">
              <label htmlFor="api-key-org" className="text-sm font-medium">
                {t('apiKeyForm.organization')}<span className="text-destructive">*</span>
              </label>
              <select
                id="api-key-org"
                data-testid="api-key-org-select"
                value={orgId}
                onChange={e => { answered('orgId'); setOrgId(e.target.value); }}
                {...refusal('orgId')}
                className={cn(
                  'h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring',
                  errors.orgId && 'border-destructive focus:ring-destructive'
                )}
              >
                <option value="" disabled>{t('apiKeyForm.selectOrganization')}</option>
                {organizations!.map(o => (
                  <option key={o.id} value={o.id}>{o.name}</option>
                ))}
              </select>
              {reason('orgId')}
            </div>
          )}

          {/* Expiration */}
          <div className="space-y-2">
            <label htmlFor="api-key-expires-at" className="text-sm font-medium">{t('apiKeyForm.expiration')}</label>
            <div className="flex items-center gap-4">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={neverExpires}
                  onChange={e => { answered('expiresAt'); setNeverExpires(e.target.checked); }}
                  className="h-4 w-4 rounded border-border"
                />
                {t('apiKeyForm.neverExpires')}</label>
            </div>
            {!neverExpires && (
              <input
                id="api-key-expires-at"
                data-testid="api-key-expires-at"
                type="date"
                value={expiresAt}
                onChange={e => { answered('expiresAt'); setExpiresAt(e.target.value); }}
                {...refusal('expiresAt')}
                min={localDateInputValue()}
                className={cn(
                  'h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring',
                  errors.expiresAt && 'border-destructive focus:ring-destructive'
                )}
              />
            )}
            {reason('expiresAt')}
          </div>

          {/* Rate Limit */}
          <div className="space-y-2">
            <label htmlFor="api-key-rate-limit" className="text-sm font-medium">
              {t('apiKeyForm.rateLimitRequestsPerHour')}</label>
            <input
              ref={rateLimitRef}
              id="api-key-rate-limit"
              type="number"
              value={rateLimit}
              onChange={e => { answered('rateLimit'); setRateLimit(e.target.value); }}
              placeholder={formatNumber(DEFAULT_RATE_LIMIT)}
              {...refusal('rateLimit', 'api-key-rate-limit-hint')}
              min={1}
              className={cn(
                'h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring',
                errors.rateLimit && 'border-destructive focus:ring-destructive'
              )}
            />
            {reason('rateLimit')}
            <p id="api-key-rate-limit-hint" className="text-xs text-muted-foreground">
              {t('apiKeyForm.rateLimitHint', { limit: formatNumber(DEFAULT_RATE_LIMIT) })}</p>
          </div>

          {/* Scopes */}
          <div id={FIELD_IDS.scopes} role="group" aria-labelledby="api-key-scopes-label" className="space-y-2">
            <div className="flex items-center justify-between">
              <span id="api-key-scopes-label" className="text-sm font-medium">
                {t('apiKeyForm.scopes')}<span className="text-destructive">*</span>
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={handleSelectAll}
                  className="text-xs font-medium text-primary hover:underline"
                >
                  {t('apiKeyForm.selectAll')}</button>
                <span className="text-muted-foreground">|</span>
                <button
                  type="button"
                  onClick={handleClearAll}
                  className="text-xs font-medium text-primary hover:underline"
                >
                  {t('apiKeyForm.clearAll')}</button>
              </div>
            </div>
            <div className="max-h-64 space-y-2 overflow-y-auto rounded-md border p-3">
              {API_KEY_SCOPES.map(scope => {
                const isDisabled = scope.adminOnly && !isAdmin;
                return (
                  <label
                    key={scope.id}
                    className={cn(
                      'flex items-start gap-3 rounded-md p-2 transition',
                      isDisabled ? 'opacity-50 cursor-not-allowed' : 'hover:bg-muted cursor-pointer'
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={scopes.includes(scope.id)}
                      onChange={() => handleScopeToggle(scope.id)}
                      disabled={isDisabled}
                      {...refusal('scopes')}
                      className="mt-0.5 h-4 w-4 rounded border-border"
                    />
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-medium">{t(/* i18n-dynamic */ scope.labelKey)}</span>
                        {scope.adminOnly && (
                          <span className={cn('rounded px-1.5 py-0.5 text-xs font-medium', STATUS_CHIP.neutral)}>
                            {t('apiKeyForm.adminOnly')}</span>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground">{t(/* i18n-dynamic */ scope.descriptionKey)}</p>
                    </div>
                  </label>
                );
              })}
            </div>
            {reason('scopes')}
          </div>

          {/* MCP tool areas — only relevant when the key can reach the AI/MCP interface */}
          {hasAiScope && (
            <div className="space-y-2" data-testid="api-key-mcp-domains-section">
              <McpDomainPicker
                idPrefix="api-key"
                value={mcpDomains}
                onChange={setMcpDomains}
                disabled={loading}
              />
              <p className="text-xs text-muted-foreground">{tc('longTail.mcpDomains.apiKeyHint')}</p>
            </div>
          )}

          {/* MCP tool list — presentation only, same relevance rule as the areas above */}
          {hasAiScope && (
            <McpToolListModeField
              idPrefix="api-key"
              variant="key"
              value={mcpToolListMode}
              effective={null}
              deploymentDefault={mcpToolListDefault}
              onChange={setMcpToolListMode}
              disabled={loading}
            />
          )}

          </LostAnswerFields>

          {lost && <LostAnswerNotice lost={lost} id="api-key-form-lost" testId="api-key-form-lost" />}

          {/* Actions */}
          <div className="flex flex-wrap items-center justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={onCancel}
              // The answer, or that none came, is said in this window.
              disabled={loading}
              className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
            >
              {t('apiKeyForm.cancel')}</button>
            <button
              type="submit"
              disabled={loading || !mcpDomainsValid}
              {...(lost && heldBy(lost, 'api-key-form-lost'))}
              className={cn('inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60', HELD_BUTTON)}
            >
              {loading ? t('apiKeyForm.creating') : t('apiKeyForm.createKey')}
            </button>
          </div>
        </form>
      </Dialog>
      {discardDialog}
    </>
  );
}
