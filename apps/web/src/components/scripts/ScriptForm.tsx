import { useMemo, useState, useEffect, useLayoutEffect, useId, useRef, useCallback, type ComponentType } from 'react';
import { useForm, useFieldArray, Controller, get, type FieldErrors, type UseFormRegisterReturn } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { zodResolver } from '@hookform/resolvers/zod';
import { Plus, Trash2, Sparkles, AlertTriangle, Braces } from 'lucide-react';
import type { EditorProps } from '@monaco-editor/react';

import { SCRIPT_BUILTIN_PARAMETER_KEYS, SCRIPT_PARAMETER_SOURCES, scriptSecretEnvName } from '@breeze/shared';
import ScriptAiPanel from './ScriptAiPanel';
import ScriptTestRunner from './ScriptTestRunner';
import { usePermissionsUnread } from './useScriptLock';
import CollapsibleSection from './CollapsibleSection';
import ScriptSecurityReview from './ScriptSecurityReview';
import ScriptVariablePicker from './ScriptVariablePicker';
import TenantVariableMenu from './TenantVariableMenu';
import { findUnknownVariableKeys, useTenantVariablesRead, type TenantVariableEntry } from '@/lib/tenantVariableTokens';
import HelpTooltip from '../shared/HelpTooltip';
import CustomFieldHelp from './CustomFieldHelp';
import { cn } from '@/lib/utils';
import { configureMonacoLoader } from '@/lib/monacoLoader';
import { useScriptAiStore } from '@/stores/scriptAiStore';
import type { ScriptFormBridge } from '@/stores/scriptAiStore';
import type { OSType } from './ScriptList';
import { useOrgStore } from '@/stores/orgStore';
import { useAuthStore } from '@/stores/auth';
import { usePermissions } from '@/lib/permissions';
import { useJwtClaims } from '@/lib/authScope';
import {
  scriptSchema, languageOptions, categoryOptions,
  runAsOptions, parameterTypeOptions, severityOptions,
  rowsToMapping, parameterBindingKey, parameterSource, stripSecretParameterValueFields,
  secretParameterRequired,
  type ScriptFormDefaults, type ScriptFormValues, type ScriptSubmitValues,
} from './ScriptFormSchema';
import { formatNumber } from '@/lib/i18n/format';
import { useStableT } from '@/lib/i18n/useStableT';
import { useHydrated } from '@/hooks/useHydrated';
import { useListFocus } from '../shared/list/useListFocus';
import ReadFailed from '../shared/ReadFailed';
import PermissionFieldset, { ReadOnlyNote } from '../settings/PermissionFieldset';
import { useUnsavedGuard } from '../settings/partnerSettings/useUnsavedGuard';

export type { ScriptFormValues, ScriptParameter, ScriptSubmitValues } from './ScriptFormSchema';

/**
 * The variable-binding cell: a free-text key plus the shared picker.
 *
 * Serves BOTH variable-backed arms, and the two are exact mirrors of each other
 * (#3409 PR4c-2):
 *
 * - `mode="plain"` (`source: 'tenantVariable'`) wants a NON-secret; picking a
 *   secret is refused by the API at save.
 * - `mode="secret"` (`source: 'tenantSecret'`) wants a SECRET; the value is
 *   never substituted into the script, it reaches the agent only as
 *   `BREEZE_VAR_<UPPER(name)>`, so a plain variable there is the error.
 *
 * One component rather than two so the picker predicate, the typed-key warning
 * and the field chrome cannot drift apart between the arms.
 *
 * Its own component purely so the warning can own a `useId` — the row lives
 * inside a `.map`, where a hook cannot be called, and a single shared id would
 * mean two parameters bound to two different secrets announce only one of them
 * (the same rule `VariableInput` follows for its two warning paragraphs).
 *
 * The warning is deliberately advisory rather than a submit gate: the API
 * rejects a mismatched binding with a 400 at save, so the point here is to say
 * so BEFORE the round trip, not to re-implement the rule. Typing a key by hand
 * is still allowed — the picker disables the wrong rows, but a key can also be
 * re-classified after the script was authored.
 */
function TenantVariableBindingField({
  registration,
  value,
  variables,
  emptyText,
  onPick,
  error,
  mode = 'plain',
  parameterName = '',
  locked = false,
}: {
  registration: UseFormRegisterReturn;
  value: string;
  variables: TenantVariableEntry[];
  /** Why the menu has no row; see `TenantVariableMenu`. */
  emptyText?: string;
  onPick: (key: string) => void;
  error?: string;
  mode?: 'plain' | 'secret';
  parameterName?: string;
  /** The key can be read but not changed. */
  locked?: boolean;
}) {
  const { t } = useTranslation('scripts');
  const warnId = useId();
  const inputId = useId();
  const errorId = useId();
  const secretMode = mode === 'secret';
  const matched = variables.find(v => v.key === value);
  // Only a KNOWN variable can be judged: an unknown key is a legitimate
  // mid-typing state (and, for partner-wide scripts, a key that exists in
  // another org), so it warns about nothing.
  const mismatch = secretMode ? !!value && matched !== undefined && !matched.isSecret : !!matched?.isSecret;
  const warningTestId = secretMode
    ? 'script-parameter-not-secret-warning'
    : 'script-parameter-secret-warning';

  return (
    <div className="space-y-1 sm:col-span-2">
      <label htmlFor={inputId} className="text-xs font-medium text-muted-foreground">
        {t('scriptForm.parameterBinding.variableLabel')}
      </label>
      <div className="flex items-stretch gap-2">
        <input
          {...registration}
          placeholder={t('scriptForm.parameterBinding.variablePlaceholder')}
          id={inputId}
          aria-invalid={mismatch || !!error || undefined}
          aria-describedby={[mismatch && warnId, error && errorId].filter(Boolean).join(' ') || undefined}
          className={cn(
            'h-9 min-w-0 flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring',
            mismatch && 'border-destructive/60 focus:ring-destructive/40'
          )}
        />
        {!locked && <TenantVariableMenu
          variables={variables}
          emptyText={emptyText}
          onSelect={onPick}
          // The parameter stores the bare KEY, so the row's secondary line is
          // the key itself — showing `{{var.key}}` here would advertise a shape
          // this field must not contain.
          formatDetail={key => key}
          selectable={secretMode ? v => v.isSecret : undefined}
          disabledReason={
            secretMode
              ? v => (v.isSecret ? undefined : t('scriptForm.parameterBinding.notSecretRow'))
              : undefined
          }
          trigger={<Braces className="h-3.5 w-3.5" />}
          triggerTitle={t('scriptForm.parameterBinding.chooseTitle')}
          triggerClassName="h-9 shrink-0 bg-background px-3"
        />}
      </div>
      {mismatch && (
        <p
          id={warnId}
          data-testid={warningTestId}
          className="flex items-start gap-1.5 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            {secretMode
              ? t('scriptForm.parameterBinding.notSecret', { key: value })
              : t('scriptForm.parameterBinding.secretRejected', { key: value })}
          </span>
        </p>
      )}
      {secretMode && (
        <p
          data-testid="script-parameter-secret-hint"
          className="text-xs text-muted-foreground"
        >
          {t('scriptForm.parameterBinding.secretHint', {
            // `name` is the env-var key, so the hint is only accurate once the
            // row is named; until then it shows the shape, not a real name.
            env: scriptSecretEnvName(parameterName || 'name'),
          })}
        </p>
      )}
      {error && <p id={errorId} className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

/**
 * Whether these keys are Ctrl or Cmd and `letter`. Shift and Caps Lock give the
 * capital letter; a keyboard without Latin letters is asked for the place of the
 * key. With Alt (AltGr is Ctrl and Alt) the keys type a character, and while a
 * text is composed they belong to it.
 */
function isShortcut(e: KeyboardEvent, letter: string): boolean {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.isComposing) return false;
  return /^[a-z]$/i.test(e.key) ? e.key.toLowerCase() === letter : e.code === `Key${letter.toUpperCase()}`;
}

/** Ties a field to the text of its error, which is read with the field when it takes the focus. */
const errorProps = (id: string, error: unknown) => (error ? { 'aria-invalid': true, 'aria-describedby': id } : {});

const ALL_OS: OSType[] = ['windows', 'macos', 'linux'];

type ScriptFormProps = {
  onSubmit?: (values: ScriptSubmitValues) => void | Promise<void>;
  /** After Save, once the form no longer asks about unsaved changes. Not after the save before a test run. */
  onSaved?: () => void;
  /** After Save, when the form was changed while it was saved: those changes are still in it. */
  onSavedWithMore?: () => void;
  onCancel?: () => void;
  /** Each change of a field, by the person or by the assistant. */
  onEdit?: () => void;
  defaultValues?: ScriptFormDefaults;
  submitLabel?: string;
  /** Why the last save was refused: shown beside Save. */
  saveError?: string;
  /** What the server said about the owner; shown at the picker. */
  ownerError?: string;
  /** Whether the form holds changes that are not saved. */
  onDirtyChange?: (dirty: boolean) => void;
  /** The person gave the changes up in the page's own question: leaving asks no second time. */
  discarded?: boolean;
  /** The categories of the other scripts, offered beside the standard ones. */
  categories?: string[];
  /** Set when those could not be read: reads them again. */
  categoriesUnread?: () => Promise<void>;
  loading?: boolean;
  /** The page is at work on the script: Save and Cancel wait. */
  held?: boolean;
  isNew?: boolean;
  // System scripts can't be re-scoped through this form (they're read-only for
  // non-system users and stay system-scope-seed-only). Hides the picker on edit.
  isSystemScript?: boolean;
  // Saved script id — enables the test runner and lets the AI panel know which
  // script it is editing. Absent for never-saved scripts.
  scriptId?: string;
  /** Why the script cannot be changed here. Set, the form shows its values locked, with this line above them. */
  readOnly?: string;
  /** False without the right to save, and while it is not known yet: nothing that needs it is offered. */
  mayWrite?: boolean;
  /** Whether the person may run scripts: the test run. */
  mayRun?: boolean;
};

export default function ScriptForm({
  onSubmit,
  onSaved,
  onSavedWithMore,
  onCancel,
  onEdit,
  defaultValues,
  submitLabel,
  saveError,
  ownerError,
  onDirtyChange,
  discarded = false,
  categories,
  categoriesUnread,
  loading,
  held = false,
  isNew = false,
  isSystemScript = false,
  scriptId,
  readOnly,
  mayWrite = true,
  mayRun = true,
}: ScriptFormProps) {
  const locked = readOnly !== undefined;
  const writable = mayWrite && !locked;
  const hydrated = useHydrated();
  const { t } = useTranslation('scripts');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  // Resolved after mount, never during render. Reading `navigator` inline made
  // SSR emit "Ctrl+S" while the client's first render produced "⌘S" on macOS,
  // which React reports as a hydration mismatch on every Mac visit. Starting
  // from the server's value and correcting in an effect keeps the first client
  // render byte-identical to the SSR output.
  const [isMac, setIsMac] = useState(false);
  useEffect(() => {
    if (navigator.platform?.includes('Mac')) setIsMac(true);
  }, []);
  const saveShortcut = isMac ? '⌘S' : 'Ctrl+S';
  const assistantShortcut = isMac ? '⌘⇧I' : 'Ctrl+Shift+I';
  // Monaco's own key. While it is off, Tab stays in the editor.
  const leaveEditorHint = t('scriptForm.editor.leaveHint', { shortcut: isMac ? 'Ctrl+Shift+M' : 'Ctrl+M' });
  const [editorMounted, setEditorMounted] = useState(false);
  const editorInstanceRef = useRef<Parameters<NonNullable<EditorProps['onMount']>>[0] | null>(null);
  const [paramsOpen, setParamsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  // Dynamic import for Monaco Editor — avoids React.lazy/Suspense which
  // can cause hydration issues during Astro View Transition DOM swaps.
  // Re-triggers after View Transition swaps the DOM so the editor reloads
  // on SPA back-navigation (e.g. scripts list → edit → list → edit).
  const [MonacoEditor, setMonacoEditor] = useState<ComponentType<EditorProps> | null>(null);
  const [editorLoadError, setEditorLoadError] = useState<string | null>(null);

  // Tear down the current Monaco instance, tolerating a throw from dispose()
  // (double-dispose, or a Monaco-internal edge case). A swallowed-but-logged
  // failure here must not abort the editor reload below or leave a stale ref
  // that the astro:page-load layout() handler would then call into. See #1186.
  const disposeEditor = useCallback(() => {
    try {
      editorInstanceRef.current?.dispose();
    } catch (err) {
      console.error('Failed to dispose previous Monaco editor:', err);
    } finally {
      editorInstanceRef.current = null;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const loadEditor = () => {
      // Dispose the previous instance before reloading. On a View-Transition
      // swap Astro replaces the document without unmounting this React tree, so
      // the wrapper's own dispose never fires — without this the orphaned editor
      // (and its listeners/DOM) leaks on every SPA back-nav (issue #1186).
      disposeEditor();
      setEditorLoadError(null);
      // Point Monaco's loader at our self-hosted /monaco/vs assets before the
      // editor module initialises it, so it never reaches cdn.jsdelivr.net
      // (which the CSP no longer allows). Chained so config() always lands
      // before the editor first inits the loader. See #1023.
      configureMonacoLoader()
        .then(() => import('@monaco-editor/react'))
        .then((mod) => {
          if (!cancelled) setMonacoEditor(() => mod.default);
        })
        .catch((err) => {
          if (!cancelled) {
            console.error('Failed to load script editor:', err);
            setEditorLoadError(stableT('scriptForm.editor.loadError'));
          }
        });
    };
    loadEditor();
    document.addEventListener('astro:after-swap', loadEditor);
    return () => {
      cancelled = true;
      document.removeEventListener('astro:after-swap', loadEditor);
      disposeEditor();
    };
  }, [disposeEditor, stableT]);

  // Force editor relayout after View Transition navigation completes
  useEffect(() => {
    const forceLayout = () => {
      requestAnimationFrame(() => editorInstanceRef.current?.layout());
    };
    document.addEventListener('astro:page-load', forceLayout);
    return () => document.removeEventListener('astro:page-load', forceLayout);
  }, []);

  // Monaco's runtime theme colors (issue #1589) are preserved across View
  // Transition swaps by the always-present global handler in
  // public/monaco-theme-persist.js (wired into Layout.astro), NOT here. The
  // earlier in-component listener (#1593) could not fire on the failing
  // navigation — scripts-list -> editor — because this component is unmounted
  // on the list page. See that file for the full rationale.

  // #3262: partner users with org_access = 'selected' cannot create or modify
  // partner-wide scripts — the server 403s them — so don't default the form to
  // an option they can't save. Absent (sessions persisted before /users/me
  // carried the field) is treated as capable: UX only, the server enforces.
  const canManagePartnerWide = useAuthStore(s => s.user?.canManagePartnerWide ?? true);

  const {
    register,
    handleSubmit,
    control,
    watch,
    getValues,
    setValue,
    reset,
    resetField,
    formState: { errors, isSubmitting, isDirty, submitCount }
  } = useForm<ScriptFormValues>({
    // Sanitized on the way in: a row switched to `tenantSecret` still carries
    // the runtime seed's `defaultValue: ''` / `options: ''` in form state (RHF
    // keeps values of unmounted inputs), and the secret arm rejects a PRESENT
    // default outright. The sanitized object is also what `handleSubmit`
    // forwards, so nothing empty reaches the API.
    resolver: ((values: ScriptFormValues, context: unknown, options: unknown) =>
      (zodResolver(scriptSchema) as never as (
        v: ScriptFormValues,
        c: unknown,
        o: unknown
      ) => unknown)(stripSecretParameterValueFields(values), context, options)) as never,
    mode: 'onTouched',
    // The form does it itself: the editor and a closed section are out of reach for this.
    shouldFocusError: false,
    defaultValues: {
      name: '',
      description: '',
      category: 'Custom',
      language: 'powershell',
      osTypes: ['windows'],
      content: '',
      parameters: [],
      timeoutSeconds: 300,
      runAs: 'system',
      exitCodeSeverityMapping: [],
      availability: canManagePartnerWide ? 'partner' : 'org',
      ...defaultValues
    }
  });

  // The server knows no user, so a form it drew started from the partner-wide
  // default. Corrected as the default, so it does not count as a change.
  const usesDefaultScope = defaultValues?.availability === undefined;
  useLayoutEffect(() => {
    if (usesDefaultScope && !canManagePartnerWide && getValues('availability') === 'partner') {
      // Only a registered field can be reset, and the picker comes later (the
      // token and the organizations are still being read) or not at all.
      register('availability');
      resetField('availability', { defaultValue: 'org' });
    }
  }, [usesDefaultScope, canManagePartnerWide, getValues, register, resetField]);

  const { fields, append, remove } = useFieldArray({
    control,
    name: 'parameters'
  });

  const {
    fields: severityFields,
    append: appendSeverity,
    remove: removeSeverity,
  } = useFieldArray({ control, name: 'exitCodeSeverityMapping' });

  const [severityOpen, setSeverityOpen] = useState(false);

  // After a row is removed: the button that removes the next one, and without any the button that adds one.
  const parameterRows = useRef<HTMLDivElement>(null);
  const severityRows = useRef<HTMLDivElement>(null);
  useListFocus(parameterRows, t('scriptForm.sections.parameters'));
  useListFocus(severityRows, t('scriptForm.sections.exitCodeSeverity'));

  // Auto-expand sections when editing a script that has existing data
  useEffect(() => {
    if (defaultValues?.parameters && defaultValues.parameters.length > 0) setParamsOpen(true);
    if (defaultValues?.timeoutSeconds !== undefined && defaultValues.timeoutSeconds !== 300) setSettingsOpen(true);
    if (defaultValues?.runAs !== undefined && defaultValues.runAs !== 'system') setSettingsOpen(true);
    if (defaultValues?.exitCodeSeverityMapping && defaultValues.exitCodeSeverityMapping.length > 0) setSeverityOpen(true);
  }, [defaultValues]);

  const { panelOpen, togglePanel } = useScriptAiStore();
  const assistantButtonRef = useRef<HTMLButtonElement>(null);
  const panelWasOpen = useRef(panelOpen);
  useLayoutEffect(() => {
    // The panel took the focus with it when it closed.
    if (panelWasOpen.current && !panelOpen && (!document.activeElement || document.activeElement === document.body)) {
      assistantButtonRef.current?.focus();
    }
    panelWasOpen.current = panelOpen;
  }, [panelOpen]);

  // Test-runner state the AI panel context reads through the bridge. Refs (not
  // state) because the bridge is memoized once and reads lazily.
  const testDeviceIdRef = useRef<string | null>(null);
  const lastTestExecutionIdRef = useRef<string | null>(null);

  const bridge: ScriptFormBridge = useMemo(() => ({
    getScriptId: () => scriptId ?? null,
    getTestDeviceId: () => testDeviceIdRef.current,
    getLastTestExecutionId: () => lastTestExecutionIdRef.current,
    getFormValues: () => getValues() as ScriptFormValues,
    setFormValues: (partial) => {
      Object.entries(partial).forEach(([key, value]) => {
        if (value !== undefined) {
          setValue(key as keyof ScriptFormValues, value as never, { shouldDirty: true });
        }
      });
    },
    takeSnapshot: () => {
      return structuredClone(getValues() as ScriptFormValues);
    },
    restoreSnapshot: (snapshot) => {
      if (snapshot) {
        Object.entries(snapshot).forEach(([key, value]) => {
          setValue(key as keyof ScriptFormValues, value as never, { shouldDirty: true });
        });
      }
    },
  }), [getValues, setValue, scriptId]);

  // Set once a save went through, not while it runs: it can still fail, and the edits are then all there is.
  const [saved, setSaved] = useState(false);
  const [savedWithMore, setSavedWithMore] = useState(false);
  const hasUnsaved = isDirty && !discarded && !locked;
  // The right can go while the form is open. What was typed cannot be saved then, and a run takes the stored script.
  useEffect(() => { if (locked && isDirty) reset(); }, [locked, isDirty, reset]);
  useUnsavedGuard(hasUnsaved, t('scriptForm.unsavedConfirm'));
  useEffect(() => { onDirtyChange?.(hasUnsaved); }, [hasUnsaved, onDirtyChange]);
  const callbacks = useRef({ onSaved, onSavedWithMore, onEdit });
  callbacks.current = { onSaved, onSavedWithMore, onEdit };
  // The form was set to what was saved, so what is dirty now was typed since.
  useEffect(() => {
    if (!saved) return;
    setSaved(false);
    setSavedWithMore(isDirty);
    if (isDirty) callbacks.current.onSavedWithMore?.();
    else callbacks.current.onSaved?.();
  }, [saved, isDirty]);
  useEffect(() => {
    const subscription = watch((_values, { name }) => { if (name) callbacks.current.onEdit?.(); });
    return () => subscription.unsubscribe();
  }, [watch]);
  const busy = held || (loading ?? isSubmitting);
  const busyRef = useRef(busy);
  busyRef.current = busy;

  const formRef = useRef<HTMLFormElement>(null);

  // Keyboard shortcuts: Ctrl or Cmd+S saves, with Shift+I it opens and closes the AI panel
  useEffect(() => {
    if (!writable) return;
    const handler = (e: KeyboardEvent) => {
      // A dialog over the form (Run, Delete) is not the form: saving would leave the page and lose it.
      const inDialog = () => document.querySelector('[role="dialog"][aria-modal="true"]') !== null;
      // The editor marks a key that it used itself.
      if (e.shiftKey && !e.defaultPrevented && isShortcut(e, 'i') && !inDialog()) {
        e.preventDefault();
        if (!e.repeat) togglePanel();
      }
      if (!e.shiftKey && isShortcut(e, 's')) {
        e.preventDefault();
        if (e.repeat || inDialog()) return;
        // Unlike a press on Save, this is not stopped by the button being off.
        if (!busyRef.current) formRef.current?.requestSubmit();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [togglePanel, writable]);

  const storedCategory = defaultValues?.category ?? '';
  // The standard categories first; then those of the scripts, which the list's bulk action can type.
  const offeredCategories = useMemo(() => {
    const others = [storedCategory, ...(categories ?? [])].filter((name) => name && !categoryOptions.includes(name));
    return [...categoryOptions, ...[...new Set(others)].sort((a, b) => a.localeCompare(b))];
  }, [storedCategory, categories]);
  const watchLanguage = watch('language');
  const watchOsTypes = watch('osTypes');
  const watchParameters = watch('parameters');
  const watchAvailability = watch('availability');
  const watchContent = watch('content');
  const watchSeverity = watch('exitCodeSeverityMapping');

  // Tenant variables (#3409). The unknown-key notice is derived from the
  // watched content and rendered beside the content error — deliberately NOT
  // part of `scriptSchema`/zodResolver, which would block the save: a key may
  // legitimately be created after the script that references it, and dispatch
  // already fails those devices loudly.
  const { permissions, can } = usePermissions();
  const rightsUnread = usePermissionsUnread(permissions === undefined);
  // Without the right the request is always refused. When the rights could not be read, the API decides.
  const mayReadVariables = permissions ? can('variables', 'read') : rightsUnread || undefined;
  const { entries: tenantVariables, error: variablesError, retry: retryVariables } = useTenantVariablesRead(mayReadVariables);
  // The read does not say that it is under way, but until an answer comes its list is one and the same
  // array, and every answer brings a new one.
  const beforeAnswer = useRef<TenantVariableEntry[] | null>(null);
  if (beforeAnswer.current === null && !variablesError) beforeAnswer.current = tenantVariables;
  // The failure stays until the next answer, but while the list is read again the menu says so.
  const [variablesRetrying, setVariablesRetrying] = useState(false);
  const readVariablesAgain = async () => {
    setVariablesRetrying(true);
    try { await retryVariables(); } finally { setVariablesRetrying(false); }
  };
  const noVariablesText = variablesError && !variablesRetrying
    ? variablesError.kind === 'forbidden' ? t('scriptForm.variables.forbidden') : t('scriptForm.variables.unread')
    : variablesRetrying || tenantVariables === beforeAnswer.current ? t('common:states.loading') : undefined;
  const knownVariableKeys = useMemo(
    () => new Set(tenantVariables.map(v => v.key)),
    [tenantVariables]
  );
  const unknownVariableKeys = useMemo(
    () =>
      findUnknownVariableKeys(watchContent ?? '', knownVariableKeys, {
        // An empty set means the list hasn't arrived (or the fetch failed) —
        // never "every token is unknown".
        requireKnownKeys: knownVariableKeys.size > 0,
      }),
    [watchContent, knownVariableKeys]
  );

  // Partner-scope detection comes from the JWT scope claim — NOT
  // `useOrgStore().partners`, which is populated only from the system-scope-only
  // `GET /orgs/partners` endpoint and so is always empty for a real partner-scope
  // user (the picker would never render for its own audience). `organizations` IS
  // populated for partner users, so it still drives the >1-org check.
  // The "Available to" picker shows for partner-scope users with >1 accessible
  // org — on create (choose initial scope) AND on edit (re-scope a script:
  // move org→org or promote to All Orgs, issue #1734). Single-org partner users
  // don't need to pick; org-scope users always write to their own org and can't
  // re-scope (the backend 403s a non-partner re-scope and forces org on create).
  const { organizations } = useOrgStore();
  const jwt = useJwtClaims();
  const isPartnerScope = jwt.status === 'resolved' && jwt.claims.scope === 'partner' && !!jwt.claims.partnerId;
  const showAvailabilityPicker = isPartnerScope && organizations.length > 1 && !isSystemScript;

  // Another owner was chosen since the form was sent: that was the answer, also to a refusal that comes later.
  const [ownerSettled, setOwnerSettled] = useState(false);
  const settleOwner = () => setOwnerSettled(true);
  const ownerSaid = ownerSettled ? undefined : ownerError;
  /** Where the focus was when the form was sent. */
  const sentFrom = useRef<Element | null>(null);
  useEffect(() => {
    if (!ownerError || ownerSettled) return;
    // Not away from a field that the person went on to while the answer was on its way.
    const at = document.activeElement;
    if (!at || at === document.body || at === sentFrom.current) formRef.current?.querySelector<HTMLElement>('#script-org')?.focus();
  }, [ownerError, ownerSettled]);
  const ownerAtPicker = showAvailabilityPicker && watchAvailability === 'org' ? ownerSaid : undefined;
  const saidAtSave = saveError ?? (ownerAtPicker ? undefined : ownerSaid);
  const savedMoreShown = !saidAtSave && !ownerAtPicker && savedWithMore && isDirty;

  const monacoLanguage = useMemo(() => {
    return languageOptions.find(l => l.value === watchLanguage)?.monacoLang || 'plaintext';
  }, [watchLanguage]);

  const isLoading = useMemo(() => loading ?? isSubmitting, [loading, isSubmitting]);
  const resolvedSubmitLabel = submitLabel ?? t('scriptForm.actions.saveScript');

  const languageLabel = (value: string) => t(/* i18n-dynamic */ `scriptForm.languages.${value}`);
  const runAsLabel = (value: string) => t(/* i18n-dynamic */ `scriptForm.runAs.${value}.label`);
  const runAsDescription = (value: string) => t(/* i18n-dynamic */ `scriptForm.runAs.${value}.description`);
  const parameterTypeLabel = (value: string) => t(/* i18n-dynamic */ `scriptForm.parameterTypes.${value}`);
  const parameterSourceLabel = (value: string) => t(/* i18n-dynamic */ `scriptForm.parameterSources.${value}`);
  const severityLabel = (value: string) => t(/* i18n-dynamic */ `scriptForm.severity.${value}`);
  const osLabel = (os: OSType) => t(/* i18n-dynamic */ `scriptForm.os.${os}`);

  // The order as stored, then the order of the buttons: off and on again is no change.
  const osOrder = [...new Set([...(defaultValues?.osTypes ?? []), ...ALL_OS])];
  const handleOsToggle = (os: OSType) => {
    const current = watchOsTypes || [];
    if (current.includes(os)) {
      if (current.length > 1) {
        setValue('osTypes', current.filter(o => o !== os), { shouldDirty: true });
      }
    } else {
      setValue('osTypes', osOrder.filter(o => o === os || current.includes(o)), { shouldDirty: true });
    }
  };

  // After a save that the check stopped, the first field with an error takes the
  // focus. It waits for the render that shows the errors, so that the field has
  // its text by then, and (#12669) that removes `inert` from a closed section.
  const editorRegionRef = useRef<HTMLDivElement>(null);
  const [focusField, setFocusField] = useState<HTMLElement | null>(null);
  /** Where the last save stopped, and whether the focus was there already: then no focus reads the error, a region does. */
  const [stoppedAt, setStoppedAt] = useState<{ path: string; hadFocus: boolean } | null>(null);
  useEffect(() => {
    if (!focusField || isSubmitting) return;
    setFocusField(null);
    if (focusField === editorRegionRef.current && editorInstanceRef.current) editorInstanceRef.current.focus();
    else focusField.focus();
  }, [focusField, isSubmitting]);

  const onInvalid = useCallback((formErrors: FieldErrors<ScriptFormValues>) => {
    // In the order of the page. `register` gives a field its path as its name; what it does not know carries `data-field`.
    const pathOf = (el: HTMLElement) => el.dataset.field ?? el.getAttribute('name') ?? '';
    const field = [...(formRef.current?.querySelectorAll<HTMLElement>('[name], [data-field]') ?? [])]
      .find(el => pathOf(el) !== '' && get(formErrors, pathOf(el)) !== undefined);
    if (!field) return;
    const openSection = ({
      parameters: setParamsOpen,
      timeoutSeconds: setSettingsOpen,
      runAs: setSettingsOpen,
      exitCodeSeverityMapping: setSeverityOpen,
    } as Record<string, (open: boolean) => void>)[pathOf(field).split('.')[0]!];
    openSection?.(true);
    setFocusField(field);
    setStoppedAt({ path: pathOf(field), hadFocus: document.activeElement === field });
  }, []);

  // Save the form without navigating away — used by the test runner before a
  // run when the buffer is dirty, so the run always executes what's on screen.
  // Resolves false on validation or save failure. Marks the form pristine on
  // success so the unsaved-changes guard doesn't warn about saved work.
  const saveForTestRun = useCallback(() => new Promise<boolean>((resolve) => {
    sentFrom.current = document.activeElement;
    void handleSubmit(
      async values => {
        try {
          const { exitCodeSeverityMapping, ...rest } = values;
          setOwnerSettled(false);
          await onSubmit?.({ ...rest, exitCodeSeverityMapping: rowsToMapping(exitCodeSeverityMapping) });
          // Baseline on the SAVED snapshot, keeping the live buffer: edits
          // typed while the PUT was in flight stay dirty (so the next run
          // re-saves them and the nav guard still protects them).
          reset(values, { keepValues: true });
          resolve(true);
        } catch {
          resolve(false);
        }
      },
      formErrors => {
        onInvalid(formErrors);
        resolve(false);
      }
    )();
  }), [handleSubmit, onSubmit, reset, getValues, onInvalid]);

  const addParameter = () => {
    append({
      name: '',
      type: 'string',
      defaultValue: '',
      required: false,
      options: '',
      // Seeded explicitly (#3409 PR3): a new row must start on the same
      // invoker-supplied binding every parameter had before sourced
      // parameters existed.
      source: 'runtime'
    });
  };

  /**
   * Switch a row's source, clearing the other arms' binding keys.
   *
   * zodResolver strips them from the submitted values anyway (each union arm
   * only declares its own key), but leaving them in form state makes a row that
   * is switched back look bound to a key the user already abandoned — and the
   * secret warning below would then fire off a key this row no longer uses.
   * `builtin` is seeded with the first vocabulary entry so its `<select>` starts
   * on the value it visually displays rather than on an empty non-option.
   */
  const handleParameterSourceChange = (index: number, next: string) => {
    const set = (field: string, value: unknown) => {
      setValue(
        `parameters.${index}.${field}` as unknown as keyof ScriptFormValues,
        value as never,
        { shouldDirty: true }
      );
    };
    set('source', next);
    // Both variable-backed arms store the key under `variableKey`, so switching
    // between them must clear it too — a secret key left behind on the plain arm
    // (or the reverse) is exactly the mismatch the API 400s.
    set('variableKey', '');
    set('fieldKey', '');
    set('builtinKey', next === 'builtin' ? SCRIPT_BUILTIN_PARAMETER_KEYS[0] : '');
    if (next === 'tenantSecret') {
      // The secret arm is `{type:'string'}` with NO defaultValue and NO
      // options — the inputs are cleared here so switching back does not
      // resurrect an abandoned value; `stripSecretParameterValueFields` is what
      // keeps the resulting `''` out of the schema and off the wire. `required`
      // starts ON (#12613: the author may clear it for an optional secret).
      // It is not reset when switching away: `true` is a legitimate value on
      // every other arm, and clobbering it would throw away an intentional
      // choice.
      set('type', 'string');
      set('required', true);
      set('defaultValue', '');
      set('options', '');
    }
  };

  /**
   * Per-row field errors. The definitions schema is a discriminated union, so
   * `errors.parameters[i]` is a union of per-arm error shapes and TS cannot see
   * `variableKey` on the runtime arm — the error object itself is a plain
   * record at runtime.
   */
  const parameterFieldError = (index: number, field: string): string | undefined => {
    const row = errors.parameters?.[index] as Record<string, { message?: string }> | undefined;
    return row?.[field]?.message;
  };
  /** An error of the whole list, such as too many parameters. */
  const parametersError = (errors.parameters as { message?: string; root?: { message?: string } } | undefined)?.root?.message
    ?? (errors.parameters as { message?: string } | undefined)?.message;

  const stoppedError = stoppedAt && (get(errors, stoppedAt.path) as { message?: string; root?: { message?: string } } | undefined);
  const contentStopped = stoppedAt?.path === 'content';

  // Save is not `disabled` while it works, so that the focus stays on it. Enter in a field sends the form too.
  const sending = useRef(false);

  return (
    <form
      ref={formRef}
      // zodResolver(scriptSchema) is the actual validation (see
      // errors.timeoutSeconds etc. below) — the input's min/max/pattern
      // attributes are decorative only. Without noValidate, the browser's
      // own constraint validation runs first and tries to focus the first
      // invalid field; since #7179 that field can be inside a collapsed,
      // now-`inert` CollapsibleSection and unfocusable, which is exactly
      // the class of bug noValidate + the zod resolver avoids entirely.
      noValidate
      // An Enter that is held down would save again after each answer, and remove row after row, as the focus goes to the next one.
      onKeyDown={event => {
        if (event.repeat && event.key === 'Enter' && (event.target as Element).matches('input, button[type="submit"], [data-focus-row] button')) event.preventDefault();
      }}
      onSubmit={event => {
        event.preventDefault();
        if (!writable || busyRef.current || sending.current) return;
        sending.current = true;
        sentFrom.current = document.activeElement;
        void handleSubmit(async values => {
          // The fields as they are saved: a comparison with the parsed `values` would find changes that nobody made.
          const asSaved = structuredClone(getValues()) as ScriptFormValues;
          try {
            const { exitCodeSeverityMapping, ...rest } = values;
            const submitValues: ScriptSubmitValues = {
              ...rest,
              exitCodeSeverityMapping: rowsToMapping(exitCodeSeverityMapping),
            };
            setOwnerSettled(false);
            await onSubmit?.(submitValues);
            reset(asSaved, { keepValues: true });
            setSaved(true);
          } catch {
            // Save failed: the page says why, and the form still asks before it is left.
          }
        }, onInvalid)(event).finally(() => { sending.current = false; });
      }}
      className="space-y-8 rounded-lg border bg-card p-6 shadow-xs"
    >
      <ReadOnlyNote allowed={!locked} text={readOnly} className="" />
      <PermissionFieldset allowed={!locked} note={false} className="space-y-8">
      {/* Availability picker — partner-scope users with >1 org. On create it
          sets the initial scope; on edit it re-scopes the script (move org→org
          or promote to All Orgs, issue #1734). The checked radio is driven by
          react-hook-form's `availability` default (seeded from the current
          scope on edit), so no hardcoded defaultChecked. */}
      {showAvailabilityPicker && (
        <fieldset className="space-y-2 rounded-md border p-4">
          <legend className="px-1 text-sm font-medium">{t('scriptForm.availability.title')}</legend>
          {!isNew && !locked && (
            <p className="text-xs text-muted-foreground">
              {t('scriptForm.availability.description')}
            </p>
          )}
          <label className={cn(
            'flex items-center gap-2 text-sm',
            !canManagePartnerWide && 'text-muted-foreground'
          )}>
            <input
              type="radio"
              value="partner"
              disabled={!canManagePartnerWide}
              {...register('availability', { onChange: settleOwner })}
            />
            {t('scriptForm.availability.partner')}
          </label>
          {!canManagePartnerWide && !locked && (
            <p className="pl-6 text-xs text-muted-foreground">
              {t('scriptForm.availability.requiresFullPartnerAccess')}
            </p>
          )}
          <label className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              value="org"
              {...register('availability', { onChange: settleOwner })}
            />
            {t('scriptForm.availability.organization')}
          </label>
          {watchAvailability === 'org' && (
            <div className="mt-2 space-y-1 pl-6">
              <label htmlFor="script-org" className="text-xs font-medium text-muted-foreground">
                {t('common:labels.organization')}
              </label>
              <select
                id="script-org"
                aria-invalid={ownerAtPicker ? true : undefined}
                aria-describedby={ownerAtPicker ? 'script-org-error' : undefined}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register('orgId', { onChange: settleOwner })}
              >
                <option value="">{t('scriptForm.availability.selectOrganization')}</option>
                {organizations.map(org => (
                  <option key={org.id} value={org.id}>{org.name}</option>
                ))}
              </select>
              {ownerAtPicker && (
                <p id="script-org-error" role="alert" className="text-xs text-destructive">{ownerAtPicker}</p>
              )}
            </div>
          )}
        </fieldset>
      )}

      {/* Basic Information */}
      <div className="grid gap-6 md:grid-cols-2">
        <div className="space-y-2">
          <label htmlFor="script-name" className="text-sm font-medium">
            {t('scriptForm.fields.name')}
          </label>
          <input
            id="script-name"
            placeholder={t('scriptForm.placeholders.name')}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...errorProps('script-name-error', errors.name)}
            {...register('name')}
          />
          {errors.name && <p id="script-name-error" className="text-sm text-destructive">{errors.name.message}</p>}
        </div>

        <div className="space-y-2">
          <label htmlFor="script-category" className="text-sm font-medium">
            {t('scriptForm.fields.category')}
          </label>
          <select
            id="script-category"
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...errorProps('script-category-error', errors.category)}
            {...register('category')}
          >
            {offeredCategories.map(cat => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </select>
          {errors.category && <p id="script-category-error" className="text-sm text-destructive">{errors.category.message}</p>}
          {categoriesUnread && writable && (
            <ReadFailed message={t('scriptForm.categoriesUnread')} onRetry={categoriesUnread} testId="script-categories-unread" />
          )}
        </div>

        <div className="space-y-2 md:col-span-2">
          <label htmlFor="script-description" className="text-sm font-medium">
            {t('common:labels.description')}
          </label>
          <textarea
            id="script-description"
            placeholder={t('scriptForm.placeholders.description')}
            rows={2}
            className="w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring resize-none"
            {...register('description')}
          />
        </div>

        <div className="space-y-2">
          <label htmlFor="script-language" className="text-sm font-medium">
            {t('scriptForm.fields.language')}
          </label>
          <select
            id="script-language"
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...errorProps('script-language-error', errors.language)}
            {...register('language')}
          >
            {languageOptions.map(lang => (
              <option key={lang.value} value={lang.value}>
                {languageLabel(lang.value)}
              </option>
            ))}
          </select>
          {errors.language && <p id="script-language-error" className="text-sm text-destructive">{errors.language.message}</p>}
        </div>

        <div className="space-y-2">
          <p id="script-os-label" className="text-sm font-medium">{t('scriptForm.fields.targetOs')}</p>
          <div role="group" aria-labelledby="script-os-label" className="flex flex-wrap gap-2">
            {ALL_OS.map(os => (
              <button
                key={os}
                type="button"
                data-field="osTypes"
                aria-pressed={watchOsTypes?.includes(os) ?? false}
                aria-describedby={errors.osTypes ? 'script-os-error' : undefined}
                onClick={() => handleOsToggle(os)}
                className={cn(
                  'rounded-md border px-3 py-2 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50',
                  watchOsTypes?.includes(os)
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-input bg-background hover:bg-muted'
                )}
              >
                {osLabel(os)}
              </button>
            ))}
          </div>
          {errors.osTypes && <p id="script-os-error" className="text-sm text-destructive">{errors.osTypes.message}</p>}
        </div>
      </div>
      </PermissionFieldset>

      {/* Script Content + AI Panel */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 id="script-content-label" className="text-base font-bold tracking-tight">{t('scriptForm.sections.content')}</h3>
          {writable && <div className="flex items-center gap-2">
            <ScriptVariablePicker
              variables={tenantVariables}
              emptyText={noVariablesText}
              editorRef={editorInstanceRef}
              content={watchContent ?? ''}
              // Content lives in react-hook-form, not component state — write it
              // back the same way ScriptFormBridge does so the AI panel and the
              // picker can't fight over it.
              onInsert={next => setValue('content', next, { shouldDirty: true })}
            />
            <button
              ref={assistantButtonRef}
              type="button"
              onClick={togglePanel}
              aria-expanded={panelOpen}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition',
                panelOpen
                  ? 'bg-primary text-primary-foreground'
                  : 'border hover:bg-muted'
              )}
              title={t('scriptForm.ai.toggleTitle', { shortcut: assistantShortcut })}
            >
              <Sparkles className="h-3.5 w-3.5" />
              {t('scriptForm.ai.button')}
            </button>
          </div>}
        </div>
        {/* Above the editor: its first line, where the focus goes, and this text fit on a small screen together. */}
        <div>
          {/* Always there, so that a text is read out when it appears. A new save makes it a new text, which is read again. */}
          <div role="alert">
            {contentStopped && errors.content && <p key={submitCount} className="mb-1 text-sm text-destructive">{errors.content.message}</p>}
          </div>
          {/* The focus is on an earlier field, whose own error is read: this one is only shown. */}
          {!contentStopped && errors.content && <p className="mb-1 text-sm text-destructive">{errors.content.message}</p>}
          {/* In an editor that cannot be written in, Tab moves on by itself. */}
          {writable && <p className="text-xs text-muted-foreground">{leaveEditorHint}</p>}
        </div>
        <div className="flex rounded-md border">
          <div
            ref={editorRegionRef}
            data-field="content"
            // Only while there is no editor: then it takes the focus in its place. The editor has a name of its own.
            {...(editorMounted ? {} : { role: 'group', 'aria-labelledby': 'script-content-label' })}
            tabIndex={-1}
            className="min-w-0 flex-1"
          >
            <Controller
              name="content"
              control={control}
              render={({ field }) =>
                MonacoEditor ? (
                  <MonacoEditor
                    height="600px"
                    language={monacoLanguage}
                    loading={t('scriptForm.editor.loading')}
                    value={field.value}
                    onChange={(value) => { if (!locked) field.onChange(value || ''); }}
                    onMount={(editor) => {
                      editorInstanceRef.current = editor;
                      setEditorMounted(true);
                      requestAnimationFrame(() => editor.layout());
                    }}
                    theme="vs-dark"
                    options={{
                      ariaLabel: writable ? `${t('scriptForm.sections.content')}. ${leaveEditorHint}` : t('scriptForm.sections.content'),
                      // A fieldset does not lock the editor. Its text can still be selected and copied.
                      readOnly: locked,
                      domReadOnly: locked,
                      readOnlyMessage: readOnly ? { value: readOnly } : undefined,
                      minimap: { enabled: false },
                      fontSize: 14,
                      lineNumbers: 'on',
                      scrollBeyondLastLine: false,
                      wordWrap: 'on',
                      automaticLayout: true,
                      tabSize: 2,
                      padding: { top: 12, bottom: 12 }
                    }}
                  />
                ) : (
                  <div className="flex items-center justify-center u-h-px-600 bg-[#1e1e1e]">
                    <div className="text-center text-white/60">
                      {editorLoadError ? (
                        <>
                          <p className="text-sm text-red-400">{editorLoadError}</p>
                          <button type="button" onClick={() => window.location.reload()} className="mt-2 text-xs underline hover:text-white">
                            {t('scriptForm.editor.refreshPage')}
                          </button>
                        </>
                      ) : (
                        <>
                          <div className="h-6 w-6 animate-spin rounded-full border-2 border-white/40 border-t-white mx-auto" />
                          <p className="mt-2 text-sm">{t('scriptForm.editor.loading')}</p>
                        </>
                      )}
                    </div>
                  </div>
                )
              }
            />
          </div>
          {panelOpen && writable && <ScriptAiPanel bridge={bridge} />}
        </div>
        {writable && <CustomFieldHelp
          language={watchLanguage}
          editorRef={editorInstanceRef}
          content={watchContent ?? ''}
          onInsert={next => setValue('content', next, { shouldDirty: true })}
        />}
        {variablesError && (variablesError.kind === 'forbidden' ? (
          <p className="text-xs text-muted-foreground" data-testid="script-variables-unread">{t('scriptForm.variables.forbidden')}</p>
        ) : (
          <ReadFailed message={t('scriptForm.variables.unread')} onRetry={readVariablesAgain} testId="script-variables-unread" />
        ))}
        {unknownVariableKeys.length > 0 && (
          <p
            data-testid="script-variable-warning"
            className="flex items-start gap-1.5 text-sm text-amber-600 dark:text-amber-500"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              {t('scriptForm.variables.unknown', { keys: unknownVariableKeys.join(', ') })}
            </span>
          </p>
        )}
        {/* A script that was never saved, and cannot be, has nothing to run. */}
        {mayRun && (scriptId || writable) && <ScriptTestRunner
          scriptId={scriptId}
          osTypes={watchOsTypes ?? []}
          parameters={watchParameters}
          timeoutSeconds={watch('timeoutSeconds')}
          isDirty={isDirty && !locked}
          onSaveChanges={saveForTestRun}
          onTestDeviceChange={(deviceId) => { testDeviceIdRef.current = deviceId; }}
          onExecutionChange={(executionId) => { lastTestExecutionIdRef.current = executionId; }}
          scriptRunAs={watch('runAs')}
        />}
      </div>

      {/* #5129 — Strict security patterns matched by the content above. Renders
          nothing unless the script actually matches one, and sits directly
          under the editor because it is a statement about what was just
          typed. */}
      <ScriptSecurityReview
        content={watchContent ?? ''}
        value={watch('acknowledgedSecurityPatterns') ?? []}
        onChange={next =>
          setValue('acknowledgedSecurityPatterns', next, { shouldDirty: true })
        }
        disabled={locked}
      />

      {/* Parameters */}
      <CollapsibleSection
        title={t('scriptForm.sections.parameters')}
        open={paramsOpen}
        onToggle={() => setParamsOpen(prev => !prev)}
        badge={fields.length > 0 ? (
          <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">{fields.length}</span>
        ) : undefined}
      >
        <div ref={parameterRows}>
        <PermissionFieldset allowed={!locked} note={false} className="space-y-3">
          {fields.length === 0 && (
            <p className="text-sm text-muted-foreground">
              {t('scriptForm.parameters.emptyPrefix')}{' '}
              <code className="rounded bg-muted px-1 py-0.5 text-xs font-mono">$paramName</code>{' '}
              {t('scriptForm.parameters.emptyMiddle')}{' '}
              <code className="rounded bg-muted px-1 py-0.5 text-xs font-mono">sys.argv</code>{' '}
              {t('scriptForm.parameters.emptySuffix')}
            </p>
          )}
          {fields.map((field, index) => {
            const row = watchParameters?.[index];
            const source = row ? parameterSource(row) : 'runtime';
            const isBound = source !== 'runtime';
            // A secret parameter's type and default are fixed by the schema,
            // so the inputs that would edit them are not rendered — offering a
            // control whose every non-default value is a 400 is worse than not
            // offering it. `required` IS editable (#12613), through its own
            // checkbox below.
            const isSecretParam = source === 'tenantSecret';
            const fieldId = (name: string) => `script-parameter-${index}-${name}`;
            /** The props of a field of this row, and the text of its error. */
            const errorOf = (name: string) => errorProps(`${fieldId(name)}-error`, parameterFieldError(index, name));
            const errorText = (name: string) => {
              const message = parameterFieldError(index, name);
              return message && <p id={`${fieldId(name)}-error`} className="text-xs text-destructive">{message}</p>;
            };
            return (
            <div key={field.id} data-focus-row={field.id} role="group" aria-label={t('scriptForm.parameters.rowLabel', { index: index + 1 })} className="rounded-md border bg-muted/20 p-4">
              <div className="flex items-start gap-3">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-muted-foreground mt-2">{index + 1}</span>
                <div className="flex-1 min-w-0 grid grid-cols-1 gap-4 sm:grid-cols-2 md:grid-cols-4">
                  <div className="space-y-1">
                    <label htmlFor={fieldId('name')} className="text-xs font-medium text-muted-foreground">{t('common:labels.name')}</label>
                    <input id={fieldId('name')} {...errorOf('name')} placeholder={t('scriptForm.placeholders.parameterName')} className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring" {...register(`parameters.${index}.name`)} />
                    {errorText('name')}
                  </div>
                  <div className="space-y-1">
                    <label htmlFor={fieldId('source')} className="text-xs font-medium text-muted-foreground">{t('scriptForm.fields.source')}</label>
                    {/* Deliberately controlled rather than `register`ed: changing
                        the source must write the new arm AND clear the previous
                        arm's binding key in one pass, and a registered select
                        gives no ordering guarantee between RHF's own write and
                        a user `onChange` hook. */}
                    <select
                      id={fieldId('source')}
                      data-field={`parameters.${index}.source`}
                      {...errorOf('source')}
                      aria-label={t('scriptForm.parameters.sourceAriaLabel', { index: index + 1 })}
                      className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                      value={source}
                      onChange={e => handleParameterSourceChange(index, e.target.value)}
                    >
                      {SCRIPT_PARAMETER_SOURCES.map(value => <option key={value} value={value}>{parameterSourceLabel(value)}</option>)}
                    </select>
                    {errorText('source')}
                  </div>
                  {(source === 'tenantVariable' || isSecretParam) && (
                    <TenantVariableBindingField
                      registration={register(`parameters.${index}.variableKey` as unknown as keyof ScriptFormValues)}
                      value={(row && parameterBindingKey(row)) || ''}
                      variables={tenantVariables}
                      emptyText={noVariablesText}
                      error={parameterFieldError(index, 'variableKey')}
                      mode={isSecretParam ? 'secret' : 'plain'}
                      parameterName={row?.name ?? ''}
                      locked={locked}
                      onPick={key => setValue(
                        `parameters.${index}.variableKey` as unknown as keyof ScriptFormValues,
                        key as never,
                        { shouldDirty: true }
                      )}
                    />
                  )}
                  {source === 'deviceCustomField' && (
                    <div className="space-y-1 sm:col-span-2">
                      <div className="flex items-center gap-1 text-xs font-medium text-muted-foreground">
                        <label htmlFor={fieldId('fieldKey')}>{t('scriptForm.parameterBinding.fieldLabel')}</label>
                        {!locked && <HelpTooltip
                          // Literal `{{paramName}}` in the copy; passed as a value so i18next
                          // does not treat it as an interpolation slot.
                          text={t('scriptForm.parameterBinding.fieldHelp', { paramName: '{{paramName}}' })}
                          ariaLabel={t('scriptForm.parameterBinding.fieldHelpAriaLabel')}
                        />}
                      </div>
                      <input
                        id={fieldId('fieldKey')}
                        {...errorOf('fieldKey')}
                        placeholder={t('scriptForm.parameterBinding.fieldPlaceholder')}
                        className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                        {...register(`parameters.${index}.fieldKey` as unknown as keyof ScriptFormValues)}
                      />
                      {errorText('fieldKey')}
                    </div>
                  )}
                  {source === 'builtin' && (
                    <div className="space-y-1 sm:col-span-2">
                      <label htmlFor={fieldId('builtinKey')} className="text-xs font-medium text-muted-foreground">{t('scriptForm.parameterBinding.builtinLabel')}</label>
                      <select
                        id={fieldId('builtinKey')}
                        {...errorOf('builtinKey')}
                        className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                        {...register(`parameters.${index}.builtinKey` as unknown as keyof ScriptFormValues)}
                      >
                        {SCRIPT_BUILTIN_PARAMETER_KEYS.map(key => <option key={key} value={key}>{key}</option>)}
                      </select>
                      {errorText('builtinKey')}
                    </div>
                  )}
                  {!isSecretParam && (
                  <div className="space-y-1">
                    <label htmlFor={fieldId('type')} className="text-xs font-medium text-muted-foreground">{t('common:labels.type')}</label>
                    <select id={fieldId('type')} className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring" {...register(`parameters.${index}.type`)}>
                      {parameterTypeOptions.map(opt => <option key={opt.value} value={opt.value}>{parameterTypeLabel(opt.value)}</option>)}
                    </select>
                  </div>
                  )}
                  {/* Bound parameters keep a default — resolution is
                      `resolved value -> definition default -> missing` — but it
                      is a fallback, not a prefilled answer, so it is labelled as
                      one. */}
                  {!isSecretParam && (
                  <div className="space-y-1">
                    <label htmlFor={fieldId('defaultValue')} className="text-xs font-medium text-muted-foreground">
                      {isBound ? t('scriptForm.fields.fallbackValue') : t('scriptForm.fields.defaultValue')}
                    </label>
                    <input id={fieldId('defaultValue')} {...errorOf('defaultValue')} placeholder={t('scriptForm.placeholders.defaultValue')} className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring" {...register(`parameters.${index}.defaultValue`)} />
                    {errorText('defaultValue')}
                  </div>
                  )}
                  {/* #12613: an optional secret. Controlled (not `register`ed) so
                      the box shows the same rule `stripSecretParameterValueFields`
                      saves: a row with no stored flag is required. */}
                  {isSecretParam && (
                  <div className="space-y-1 sm:col-span-2">
                    <label className="text-xs font-medium text-muted-foreground" htmlFor={`parameter-${index}-secret-required`}>{t('common:labels.required')}</label>
                    <div className="flex items-center h-9">
                      <input
                        id={`parameter-${index}-secret-required`}
                        type="checkbox"
                        data-testid="script-parameter-secret-required"
                        aria-describedby={`parameter-${index}-secret-required-help`}
                        className="h-4 w-4 rounded border-border"
                        checked={secretParameterRequired(row)}
                        onChange={e => setValue(
                          `parameters.${index}.required` as unknown as keyof ScriptFormValues,
                          e.target.checked as never,
                          { shouldDirty: true }
                        )}
                      />
                      <span className="ml-2 text-sm">{t('common:labels.yes')}</span>
                    </div>
                    <p
                      id={`parameter-${index}-secret-required-help`}
                      data-testid="script-parameter-secret-required-help"
                      className="text-xs text-muted-foreground"
                    >
                      {t('scriptForm.parameterBinding.secretRequiredHelp', {
                        env: scriptSecretEnvName(row?.name || 'name'),
                      })}
                    </p>
                  </div>
                  )}
                  {!isSecretParam && (
                  <div className="space-y-1">
                    <label htmlFor={fieldId('required')} className="text-xs font-medium text-muted-foreground">{t('common:labels.required')}</label>
                    <div className="flex items-center h-9">
                      <input id={fieldId('required')} type="checkbox" className="h-4 w-4 rounded border-border" {...register(`parameters.${index}.required`)} />
                      <span className="ml-2 text-sm">{t('common:labels.yes')}</span>
                    </div>
                  </div>
                  )}
                  {/* `options` renders the run-time `<select>`. A bound parameter
                      is never prompted for, so a choice list has nothing to
                      drive and is hidden rather than silently ignored. */}
                  {!isBound && !isSecretParam && row?.type === 'select' && (
                    <div className="space-y-1 sm:col-span-2 md:col-span-4">
                      <label htmlFor={fieldId('options')} className="text-xs font-medium text-muted-foreground">{t('scriptForm.fields.options')}</label>
                      <input id={fieldId('options')} {...errorOf('options')} placeholder={t('scriptForm.placeholders.options')} className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring" {...register(`parameters.${index}.options`)} />
                      {errorText('options')}
                    </div>
                  )}
                  {isBound && (
                    <p className="text-xs text-muted-foreground sm:col-span-2 md:col-span-4">
                      {t('scriptForm.parameterBinding.hint')}
                    </p>
                  )}
                </div>
                {!locked && <button type="button" data-focus-first="" onClick={() => remove(index)} className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md hover:bg-muted text-destructive" title={t('scriptForm.actions.removeParameter')} aria-label={t('scriptForm.actions.removeParameterNamed', { name: row?.name || index + 1 })}>
                  <Trash2 className="h-4 w-4" />
                </button>}
              </div>
            </div>
            );
          })}
          <div data-focus-row={fields.length === 0 ? 'add' : undefined}>
          {!locked && <button type="button" onClick={addParameter} data-field="parameters" aria-describedby={parametersError ? 'script-parameters-error' : undefined} className="inline-flex items-center gap-1.5 rounded-md border border-dashed px-3 py-2 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition">
            <Plus className="h-4 w-4" />
            {t('scriptForm.actions.addParameter')}
          </button>}
          </div>
          {parametersError && <p id="script-parameters-error" className="text-sm text-destructive">{parametersError}</p>}
        </PermissionFieldset>
        </div>
      </CollapsibleSection>

      {/* Execution Settings */}
      <CollapsibleSection
        title={t('scriptForm.sections.executionSettings')}
        open={settingsOpen}
        onToggle={() => setSettingsOpen(prev => !prev)}
        // The server does not know how the language of the browser writes the time.
        summary={hydrated && <span className="text-xs text-muted-foreground">{formatNumber(Number(watch('timeoutSeconds')) || 0, { style: 'unit', unit: 'second', unitDisplay: 'narrow' })} &middot; {runAsLabel(watch('runAs'))}</span>}
      >
        <PermissionFieldset allowed={!locked} note={false} className="grid gap-6 md:grid-cols-2">
          <div className="space-y-2">
            <label htmlFor="timeout-seconds" className="text-sm font-medium">{t('scriptForm.fields.timeoutSeconds')}</label>
            <input id="timeout-seconds" type="number" min={1} max={3600} className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring" {...errorProps('timeout-seconds-error', errors.timeoutSeconds)} {...register('timeoutSeconds')} />
            {errors.timeoutSeconds && <p id="timeout-seconds-error" className="text-sm text-destructive">{errors.timeoutSeconds.message}</p>}
            <p className="text-xs text-muted-foreground">{t('scriptForm.execution.timeoutHint')}</p>
          </div>
          <div className="space-y-2">
            <label htmlFor="run-as" className="text-sm font-medium">{t('scriptForm.fields.runAs')}</label>
            <select id="run-as" className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring" {...errorProps('run-as-error', errors.runAs)} {...register('runAs')}>
              {runAsOptions.map(opt => <option key={opt.value} value={opt.value}>{runAsLabel(opt.value)}</option>)}
            </select>
            {errors.runAs && <p id="run-as-error" className="text-sm text-destructive">{errors.runAs.message}</p>}
            <p className="text-xs text-muted-foreground">
              {runAsDescription(watch('runAs'))}
              {watch('runAs') === 'elevated' && ` ${t('scriptForm.execution.elevatedHint')}`}
            </p>
          </div>
        </PermissionFieldset>
      </CollapsibleSection>

      {/* Exit-code severity mapping */}
      <CollapsibleSection
        title={t('scriptForm.sections.exitCodeSeverity')}
        open={severityOpen}
        onToggle={() => setSeverityOpen(prev => !prev)}
        badge={severityFields.length > 0 ? (
          <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">{severityFields.length}</span>
        ) : undefined}
      >
        <div ref={severityRows}>
        <PermissionFieldset allowed={!locked} note={false} className="space-y-3">
          {severityFields.length === 0 && (
            <p className="text-sm text-muted-foreground">
              {t('scriptForm.exitCodeSeverity.emptyPrefix')}{' '}
              <em>{t('scriptForm.exitCodeSeverity.suppressAlert')}</em>{' '}
              {t('scriptForm.exitCodeSeverity.emptySuffix')}
            </p>
          )}
          {severityFields.map((field, index) => (
            <div key={field.id} data-focus-row={field.id} className="flex items-start gap-3 rounded-md border bg-muted/20 p-3">
              <div className="grid min-w-0 flex-1 grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor={`script-exit-${index}-code`} className="text-xs font-medium text-muted-foreground">{t('scriptForm.fields.exitCode')}</label>
                  <input
                    id={`script-exit-${index}-code`}
                    {...errorProps(`script-exit-${index}-error`, errors.exitCodeSeverityMapping?.[index]?.exitCode)}
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    placeholder={t('scriptForm.placeholders.exitCode')}
                    className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    {...register(`exitCodeSeverityMapping.${index}.exitCode`)}
                  />
                  {errors.exitCodeSeverityMapping?.[index]?.exitCode && (
                    <p id={`script-exit-${index}-error`} className="text-xs text-destructive">
                      {errors.exitCodeSeverityMapping[index]?.exitCode?.message}
                    </p>
                  )}
                </div>
                <div className="space-y-1">
                  <label htmlFor={`script-exit-${index}-severity`} className="text-xs font-medium text-muted-foreground">{t('scriptForm.fields.severity')}</label>
                  <select
                    id={`script-exit-${index}-severity`}
                    className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    {...register(`exitCodeSeverityMapping.${index}.severity`)}
                  >
                    {severityOptions.map(opt => (
                      <option key={opt.value} value={opt.value}>{severityLabel(opt.value)}</option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground">
                    {t('scriptForm.exitCodeSeverity.suppressHint')}
                  </p>
                </div>
              </div>
              {!locked && <button
                type="button"
                data-focus-first=""
                onClick={() => removeSeverity(index)}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md hover:bg-muted text-destructive"
                title={t('scriptForm.actions.removeMapping')}
                aria-label={t('scriptForm.actions.removeMappingNamed', { code: watchSeverity?.[index]?.exitCode || index + 1 })}
              >
                <Trash2 className="h-4 w-4" />
              </button>}
            </div>
          ))}
          <div data-focus-row={severityFields.length === 0 ? 'add' : undefined}>
          {!locked && <button
            type="button"
            onClick={() => appendSeverity({ exitCode: '', severity: 'medium' })}
            className="inline-flex items-center gap-1.5 rounded-md border border-dashed px-3 py-2 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition"
          >
            <Plus className="h-4 w-4" />
            {t('scriptForm.actions.addExitCode')}
          </button>}
          </div>
        </PermissionFieldset>
        </div>
      </CollapsibleSection>

      {/* Form Actions */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        {/* The regions are always there, so that a text is read out when it appears. */}
        <div className="min-w-0 wrap-break-word">
          <div role="alert" className="sr-only">
            {stoppedAt?.hadFocus && !contentStopped && stoppedError && <p key={submitCount}>{stoppedError.message ?? stoppedError.root?.message}</p>}
          </div>
          <div role="alert">
            {saidAtSave && <p data-testid="script-save-error" className="text-sm text-destructive">{saidAtSave}</p>}
          </div>
          <div role="status">
            {savedMoreShown && <p data-testid="script-saved-with-more" className="text-sm text-muted-foreground">{t('scriptForm.savedWithMore')}</p>}
          </div>
          {writable && !saidAtSave && !savedMoreShown && (
            <p className="hidden text-xs text-muted-foreground sm:block">
              {t('scriptForm.keyboardSave', { shortcut: saveShortcut })}
            </p>
          )}
        </div>
        <div className="flex shrink-0 flex-col gap-3 sm:flex-row">
          {/* Neither word while it is not known which of them holds. */}
          {(writable || locked) && <button
            type="button"
            onClick={busy ? undefined : onCancel}
            aria-disabled={busy || undefined}
            className="h-11 w-full rounded-md border bg-background text-sm font-medium text-foreground transition hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60 sm:w-auto sm:px-6"
          >
            {locked ? t('common:actions.close') : t('common:actions.cancel')}
          </button>}
          {writable && <button
            type="submit"
            aria-disabled={busy || undefined}
            aria-busy={isLoading || undefined}
            className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:bg-primary/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-60 sm:w-auto sm:px-6"
          >
            {isLoading ? t('common:states.saving') : resolvedSubmitLabel}
          </button>}
        </div>
      </div>
    </form>
  );
}
