import { ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { EFFORT_LEVELS, type EffortLevel } from '@breeze/shared';
import { useAiModelPickerStore } from '@/stores/aiModelPickerStore';
import { useAiStore } from '@/stores/aiStore';
import { ActionMenu, type ActionMenuItem } from '../shared/ActionMenu';
import { formatCentsPerM, formatContextTokens } from './modelPickerFormat';

const NO_ALTERNATIVES: string[] = [];

/**
 * Spec §11 "Chat composer": model menu + the options the chosen model supports.
 * `row` (default) is its own bordered row above the composer; `inline` is one
 * muted line inside the composer box, under the text (the docked pane, #critique).
 */
export default function AiModelPicker({ disabled, variant = 'row' }: { disabled?: boolean; variant?: 'row' | 'inline' }) {
  const { t } = useTranslation('ai');
  const { choices, select, setOption, effective } = useAiModelPickerStore();
  const refusalAlternatives = useAiStore((s) => s.refusalAlternatives ?? NO_ALTERNATIVES);
  if (!choices || !choices.allowUserChoice || choices.choices.length === 0) return null;

  const { offeringId, options } = effective();
  const chosen = choices.choices.find((c) => c.offeringId === offeringId) ?? null;

  const inline = variant === 'inline';
  const effortLabel = t('aiModelPicker.effort');

  const label = chosen ? t('aiModelPicker.modelInUse', { model: chosen.displayName }) : t('aiModelPicker.chooseModel');
  const buttonClass = inline
    ? 'flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-muted hover:text-foreground disabled:opacity-50'
    : 'flex items-center gap-1 rounded border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50';
  const trigger = (
    <>
      {chosen?.displayName ?? t('aiModelPicker.chooseModel')}
      <ChevronDown className="h-3 w-3" aria-hidden="true" />
    </>
  );
  const items = choices.choices.map((c): ActionMenuItem => {
    const context = formatContextTokens(c.contextTokens);
    return {
      id: c.offeringId,
      testId: `ai-model-option-${c.offeringId}`,
      label: [
        c.displayName,
        c.offeringId === choices.defaultOfferingId && t('aiModelPicker.default'),
        refusalAlternatives.includes(c.offeringId) && `· ${t('aiModelPicker.suggested')}`,
      ].filter(Boolean).join(' '),
      description: [
        context && t('aiModelPicker.context', { size: context }),
        t('aiModelPicker.price', {
          input: formatCentsPerM(c.priceHint.inputCentsPerM),
          output: formatCentsPerM(c.priceHint.outputCentsPerM),
        }),
        c.disabled && (c.disabled.roleNames.length > 0
          ? t('aiModelPicker.requiresRole', { roles: c.disabled.roleNames.join(', ') })
          : t('aiModelPicker.requiresPermission')),
      ].filter(Boolean).join(' · '),
      checked: c.offeringId === offeringId,
      disabled: c.disabled !== null,
      onSelect: () => select(c.offeringId),
    };
  });

  return (
    <div
      className={inline
        ? 'flex items-center gap-1 pt-1 text-xs text-muted-foreground'
        : 'flex flex-wrap items-center gap-2 border-t px-3 pt-2 text-xs'}
      data-testid="ai-model-picker"
    >
      {disabled ? (
        <button type="button" disabled aria-label={label} title={label} data-testid="ai-model-picker-button" className={buttonClass}>
          {trigger}
        </button>
      ) : (
        <ActionMenu label={label} items={items} trigger={trigger} triggerClassName={buttonClass} testId="ai-model-picker-button" />
      )}

      {chosen && chosen.options.effort.length > 0 && (
        <label className="flex items-center gap-1">
          {inline ? <span aria-hidden="true">·</span> : effortLabel}
          <select
            disabled={disabled}
            value={options.effort ?? ''}
            onChange={(e) => setOption('effort', (e.target.value || undefined) as EffortLevel | undefined)}
            data-testid="ai-model-effort"
            aria-label={inline ? effortLabel : undefined}
            title={inline ? effortLabel : undefined}
            className={inline
              ? 'cursor-pointer rounded bg-transparent px-1 py-0.5 hover:bg-muted hover:text-foreground disabled:opacity-50'
              : 'cursor-pointer rounded border bg-background px-2 py-1 text-xs hover:bg-muted disabled:opacity-50'}
          >
            <option value="">{t('aiModelPicker.effortDefault')}</option>
            {EFFORT_LEVELS.filter((e) => chosen.options.effort.includes(e)).map((e) => (
              <option key={e} value={e}>{t(/* i18n-dynamic */ `aiModelPicker.effortLevels.${e}`)}</option>
            ))}
          </select>
        </label>
      )}

      {chosen && chosen.options.speed.includes('fast') && chosen.priceHint.fast && (
        <label className="flex items-center gap-1" data-testid="ai-model-fast">
          <input
            type="checkbox"
            disabled={disabled}
            checked={options.speed === 'fast'}
            onChange={(e) => setOption('speed', e.target.checked ? 'fast' : 'standard')}
          />
          {t('aiModelPicker.fast', {
            input: formatCentsPerM(chosen.priceHint.fast.inputCentsPerM),
            output: formatCentsPerM(chosen.priceHint.fast.outputCentsPerM),
          })}
        </label>
      )}

      {chosen && chosen.options.budgetThinking && (
        <label className="flex items-center gap-1" data-testid="ai-model-thinking">
          <input
            type="checkbox"
            disabled={disabled}
            checked={options.budgetThinking === 'on'}
            onChange={(e) => setOption('budgetThinking', e.target.checked ? 'on' : 'off')}
          />
          {t('aiModelPicker.thinking')}
        </label>
      )}
    </div>
  );
}
