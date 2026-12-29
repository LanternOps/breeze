import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useChannelTypeLabel } from '../../automations/channelTypeLabel';
import { RunContextPermissionHint, useMayChooseRunContext } from '../../common/RunContext';
import InlineEntityPicker from '../../configurationPolicies/featureTabs/InlineEntityPicker';
import '@/lib/i18n';
import { ALERT_SEVERITIES, deviceCountsSuffix, type FlowFormAction } from '@breeze/shared';
import type { ScriptParameter } from '../../scripts/ScriptFormSchema';
import { openNames, settleNames, type TypedNames } from './scriptParameterNames';
import { ScriptParametersEditor } from './ScriptParametersEditor';

/** The notify and create_alert built-ins' message ceiling (`packages/shared/src/flows/builtins.ts`). */
export const NOTIFY_MESSAGE_MAX = 4000;
const TITLE_MAX = 200;
/** The longest counts line the form appends after a script (two-digit action index). */
const COUNTS_SUFFIX_RESERVE = deviceCountsSuffix('a49_run_script').length;

export interface ScriptOption { id: string; name: string; parameters?: ScriptParameter[] | null }
export interface ChannelOption { id: string; name: string; type: string }

type ActionType = FlowFormAction['type'];
const ADDABLE: readonly ActionType[] = ['run_script', 'notify', 'create_alert'];
const NOTIFY_SEVERITIES = ['info', 'warning', 'critical'] as const;

export function newAction(type: ActionType, channels: ChannelOption[]): FlowFormAction {
  switch (type) {
    case 'run_script':
      return { type: 'run_script', scriptId: '', whenOffline: 'queue' };
    case 'notify':
      return { type: 'notify', channelId: channels[0]?.id ?? '', title: '', message: '', severity: 'info' };
    case 'create_alert':
      return { type: 'create_alert', severity: 'medium', title: '', message: '' };
  }
}

const field = 'w-full rounded-md border bg-background px-3 py-2 text-sm disabled:opacity-60';

/**
 * The ordered action list: run a script, send one notification per run, or
 * raise an alert on each device. There is no command action: a command is
 * saved as a script first. Step ids follow the position, so reordering
 * renumbers them.
 */
export function ActionsSection({
  actions,
  onChange,
  scripts,
  channels,
  scriptsLoaded = false,
  readOnly = false,
  typedNames: namesAbove,
  onTypedNamesChange: setNamesAbove,
  onNamesHeldChange,
}: {
  actions: FlowFormAction[];
  onChange: (actions: FlowFormAction[]) => void;
  scripts: ScriptOption[];
  /** The list was read, so a script it lacks is not in it. */
  scriptsLoaded?: boolean;
  channels: ChannelOption[];
  readOnly?: boolean;
  /** Parameter names as typed that the document does not hold yet, by the place of the action. Kept above where the form comes and goes. */
  typedNames?: readonly TypedNames[];
  onTypedNamesChange?: (names: TypedNames[]) => void;
  /** Whether a typed parameter name is refused, so that the document does not hold it. Must be stable. */
  onNamesHeldChange?: (held: boolean) => void;
}) {
  const { t } = useTranslation('flows');
  const { t: ts } = useTranslation('scripts');
  const mayChooseRunAs = useMayChooseRunContext();
  const channelTypeLabel = useChannelTypeLabel();

  // A key for each action that moves with it: what was typed in one stays there.
  const nextKey = useRef(0);
  const keys = useRef<number[]>([]);
  while (keys.current.length < actions.length) keys.current.push(nextKey.current++);
  keys.current.length = actions.length;
  const [namesHere, setNamesHere] = useState<readonly TypedNames[]>([]);
  const typedNames = namesAbove ?? namesHere;
  const onTypedNamesChange = setNamesAbove ?? setNamesHere;
  const typedAt = (names: readonly TypedNames[]) => actions.map((_, i) => names[i] ?? {});
  /** Null while the list does not say what the script asks for. */
  const ownParameters = (scriptId: string): readonly ScriptParameter[] | null => {
    const script = scripts.find((s) => s.id === scriptId);
    return scriptsLoaded && script ? script.parameters ?? [] : null;
  };
  const declaredIn = (scriptId: string) => ownParameters(scriptId)?.map((p) => p.name) ?? null;
  const held = actions.some((action, i) => action.type === 'run_script'
    && Object.keys(openNames(action.parameters ?? {}, typedNames[i] ?? {}, declaredIn(action.scriptId))).length > 0);
  useEffect(() => onNamesHeldChange?.(held), [held, onNamesHeldChange]);

  // Another script, or its list read again, may free a name that was refused: the document takes it over.
  // It may also make the row a field of the script: its waiting name is forgotten, or it would come back later.
  useEffect(() => {
    if (readOnly || !typedNames.some((names) => Object.keys(names).length > 0)) return;
    const settled = actions.map((action, i) =>
      settleNames(action.type === 'run_script' ? action.parameters ?? {} : {}, typedNames[i] ?? {}, action.type === 'run_script' ? declaredIn(action.scriptId) : null));
    if (settled.some(({ typed }, i) => typedNames[i] !== undefined && typed !== typedNames[i])) onTypedNamesChange(settled.map(({ typed }) => typed));
    const next = actions.map((action, i) =>
      action.type === 'run_script' && action.parameters && settled[i]!.parameters !== action.parameters ? { ...action, parameters: settled[i]!.parameters } : action);
    if (next.some((action, i) => action !== actions[i])) onChange(next);
  });

  const replace = (i: number, next: FlowFormAction) => onChange(actions.map((a, j) => (j === i ? next : a)));
  const move = (i: number, delta: -1 | 1) => {
    const j = i + delta;
    if (j < 0 || j >= actions.length) return;
    const next = [...actions];
    [next[i], next[j]] = [next[j], next[i]];
    [keys.current[i], keys.current[j]] = [keys.current[j]!, keys.current[i]!];
    const names = typedAt(typedNames);
    [names[i], names[j]] = [names[j]!, names[i]!];
    onTypedNamesChange(names);
    onChange(next);
  };

  const remove = (i: number) => {
    keys.current.splice(i, 1);
    onTypedNamesChange(typedAt(typedNames).filter((_, j) => j !== i));
    onChange(actions.filter((_, j) => j !== i));
  };

  const typeLabel = (type: ActionType) => {
    switch (type) {
      case 'run_script': return t('flowEditor.form.actions.runScript');
      case 'notify': return t('flowEditor.form.actions.notify');
      case 'create_alert': return t('flowEditor.form.actions.alert');
    }
  };

  return (
    <section className="space-y-3" data-testid="flow-form-actions">
      <h2 className="text-sm font-semibold">{t('flowEditor.form.actions.title')}</h2>
      {actions.length === 0 && <p className="text-sm text-muted-foreground">{t('flowEditor.form.actions.empty')}</p>}
      <ol className="space-y-3">
        {actions.map((action, i) => {
          const afterScript = actions.slice(0, i).some((a) => a.type === 'run_script');
          return (
            <li key={keys.current[i]} className="space-y-3 rounded-md border p-3" data-testid={`flow-form-action-${i}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium">{t('flowEditor.form.actions.position', { n: i + 1 })} · {typeLabel(action.type)}</span>
                <div className="flex gap-1">
                  <button type="button" className="rounded border px-2 py-0.5 text-xs" disabled={readOnly || i === 0} aria-label={t('flowEditor.form.actions.moveUp')} data-testid={`flow-form-action-${i}-up`} onClick={() => move(i, -1)}>↑</button>
                  <button type="button" className="rounded border px-2 py-0.5 text-xs" disabled={readOnly || i === actions.length - 1} aria-label={t('flowEditor.form.actions.moveDown')} data-testid={`flow-form-action-${i}-down`} onClick={() => move(i, 1)}>↓</button>
                  <button type="button" className="rounded border px-2 py-0.5 text-xs" disabled={readOnly} data-testid={`flow-form-action-${i}-remove`} onClick={() => remove(i)}>{t('flowEditor.form.remove')}</button>
                </div>
              </div>

              {action.type === 'run_script' && (
                <div className="grid gap-3 md:grid-cols-3">
                  <div className="text-sm md:col-span-3">
                    <InlineEntityPicker
                      testId={`flow-form-action-${i}-script`}
                      label={ts('automationForm.fields.script')}
                      labelClassName="font-medium"
                      placeholder={ts('automationForm.placeholders.selectScript')}
                      items={scripts}
                      value={action.scriptId}
                      unlistedLabel={scriptsLoaded ? ts('automationForm.notInList', { name: action.scriptId }) : action.scriptId}
                      disabled={readOnly}
                      onChange={(scriptId) => replace(i, { ...action, scriptId })}
                    />
                  </div>
                  <div className="space-y-1">
                  <label className="block space-y-1 text-sm">
                    <span className="font-medium">{ts('automationForm.fields.runAs')}</span>
                    <select
                      className={field}
                      value={action.runAs ?? ''}
                      disabled={readOnly}
                      data-testid={`flow-form-action-${i}-runas`}
                      aria-describedby={mayChooseRunAs ? undefined : `flow-form-action-${i}-runas-hint`}
                      onChange={(e) => {
                        const { runAs: _drop, ...rest } = action;
                        replace(i, e.target.value === 'system' || e.target.value === 'user' ? { ...rest, runAs: e.target.value } : rest);
                      }}
                    >
                      <option value="">{t('flowEditor.form.actions.runAsDefault')}</option>
                      <option value="system" disabled={!mayChooseRunAs && action.runAs !== 'system'}>{t('flowEditor.form.actions.runAsSystem')}</option>
                      <option value="user" disabled={!mayChooseRunAs && action.runAs !== 'user'}>{t('flowEditor.form.actions.runAsUser')}</option>
                    </select>
                  </label>
                  <RunContextPermissionHint id={`flow-form-action-${i}-runas-hint`} />
                  </div>
                  <label className="space-y-1 text-sm">
                    <span className="font-medium">{ts('automationForm.fields.whenOffline')}</span>
                    <select className={field} value={action.whenOffline} disabled={readOnly} data-testid={`flow-form-action-${i}-offline`} onChange={(e) => replace(i, { ...action, whenOffline: e.target.value === 'skip' ? 'skip' : 'queue' })}>
                      <option value="queue">{ts('automationForm.options.whenOffline.queue')}</option>
                      <option value="skip">{ts('automationForm.options.whenOffline.skip')}</option>
                    </select>
                  </label>
                  <ScriptParametersEditor
                    testId={`flow-form-action-${i}-parameters`}
                    parameters={action.parameters ?? {}}
                    own={ownParameters(action.scriptId)}
                    typed={typedNames[i] ?? {}}
                    readOnly={readOnly}
                    onChange={({ parameters, typed }) => {
                      onTypedNamesChange(typedAt(typedNames).map((names, j) => (j === i ? typed : names)));
                      const { parameters: _drop, ...rest } = action;
                      replace(i, Object.keys(parameters).length > 0 ? { ...rest, parameters } : rest);
                    }}
                  />
                </div>
              )}

              {action.type === 'notify' && (
                <div className="grid gap-3 md:grid-cols-2">
                  <label className="space-y-1 text-sm">
                    <span className="font-medium">{ts('automationForm.fields.notificationChannel')}</span>
                    <select className={field} value={action.channelId} disabled={readOnly} data-testid={`flow-form-action-${i}-channel`} onChange={(e) => replace(i, { ...action, channelId: e.target.value })}>
                      <option value="">{ts('automationForm.placeholders.selectChannel')}</option>
                      {action.channelId && !channels.some((c) => c.id === action.channelId) && <option value={action.channelId}>{action.channelId}</option>}
                      {channels.map((c) => (
                        <option key={c.id} value={c.id}>{c.name} ({channelTypeLabel(c.type)})</option>
                      ))}
                    </select>
                  </label>
                  <label className="space-y-1 text-sm">
                    <span className="font-medium">{ts('automationForm.fields.severity')}</span>
                    <select className={field} value={action.severity} disabled={readOnly} data-testid={`flow-form-action-${i}-severity`} onChange={(e) => replace(i, { ...action, severity: NOTIFY_SEVERITIES.find((s) => s === e.target.value) ?? 'info' })}>
                      <option value="info">{t('flowEditor.form.actions.severityInfo')}</option>
                      <option value="warning">{t('flowEditor.form.actions.severityWarning')}</option>
                      <option value="critical">{t('flowEditor.form.actions.severityCritical')}</option>
                    </select>
                  </label>
                  <label className="space-y-1 text-sm md:col-span-2">
                    <span className="font-medium">{t('flowEditor.form.actions.title_')}</span>
                    <input className={field} maxLength={TITLE_MAX} value={action.title} disabled={readOnly} data-testid={`flow-form-action-${i}-title`} onChange={(e) => replace(i, { ...action, title: e.target.value })} />
                  </label>
                  <label className="space-y-1 text-sm md:col-span-2">
                    <span className="font-medium">{ts('automationForm.fields.message')}</span>
                    <textarea
                      className={field}
                      rows={3}
                      maxLength={afterScript ? NOTIFY_MESSAGE_MAX - COUNTS_SUFFIX_RESERVE : NOTIFY_MESSAGE_MAX}
                      value={action.message}
                      disabled={readOnly}
                      data-testid={`flow-form-action-${i}-message`}
                      onChange={(e) => replace(i, { ...action, message: e.target.value })}
                    />
                  </label>
                  <p className="text-xs text-muted-foreground md:col-span-2">{t('flowEditor.form.actions.notifyHelp')}</p>
                  {afterScript && (
                    <p className="text-xs text-muted-foreground md:col-span-2" data-testid={`flow-form-action-${i}-counts-help`}>{t('flowEditor.form.actions.countsHelp')}</p>
                  )}
                </div>
              )}

              {action.type === 'create_alert' && (
                <div className="grid gap-3 md:grid-cols-2">
                  <label className="space-y-1 text-sm">
                    <span className="font-medium">{ts('automationForm.fields.severity')}</span>
                    <select className={field} value={action.severity} disabled={readOnly} data-testid={`flow-form-action-${i}-severity`} onChange={(e) => replace(i, { ...action, severity: ALERT_SEVERITIES.find((s) => s === e.target.value) ?? 'medium' })}>
                      {ALERT_SEVERITIES.map((s) => (
                        <option key={s} value={s}>{ts(/* i18n-dynamic */ `automationForm.severity.${s}`)}</option>
                      ))}
                    </select>
                  </label>
                  <label className="space-y-1 text-sm">
                    <span className="font-medium">{t('flowEditor.form.actions.title_')}</span>
                    <input className={field} maxLength={TITLE_MAX} value={action.title} disabled={readOnly} data-testid={`flow-form-action-${i}-title`} onChange={(e) => replace(i, { ...action, title: e.target.value })} />
                  </label>
                  <label className="space-y-1 text-sm md:col-span-2">
                    <span className="font-medium">{ts('automationForm.fields.message')}</span>
                    <textarea className={field} rows={3} maxLength={NOTIFY_MESSAGE_MAX} value={action.message} disabled={readOnly} data-testid={`flow-form-action-${i}-message`} onChange={(e) => replace(i, { ...action, message: e.target.value })} />
                  </label>
                  <p className="text-xs text-muted-foreground md:col-span-2">{t('flowEditor.form.actions.alertHelp')}</p>
                </div>
              )}
            </li>
          );
        })}
      </ol>

      {!readOnly && (
        <div className="flex flex-wrap items-center gap-2" data-testid="flow-form-actions-add">
          {ADDABLE.map((type) => (
            <button key={type} type="button" className="rounded border px-3 py-1.5 text-sm" data-testid={`flow-form-add-${type}`} onClick={() => onChange([...actions, newAction(type, channels)])}>
              + {typeLabel(type)}
            </button>
          ))}
        </div>
      )}
      <p className="text-xs text-muted-foreground" data-testid="flow-form-command-hint">
        {t('flowEditor.form.actions.commandHint')}{' '}
        <a className="text-primary hover:underline" href="/scripts">{t('flowEditor.form.actions.scriptsLink')}</a>
      </p>
    </section>
  );
}
