import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { humanizeFieldPath } from '@/lib/apiError';

/** A bare code such as `device_offline`, not a sentence. */
const ERROR_CODE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;

/**
 * The reason a tool call or request did not run, for a reader. Most reasons are
 * sentences and stay as they are. Some are the tool's bare error code: the
 * common ones have a text of their own, any other is shown in words made from
 * the code.
 */
export function useExecutionErrorText(): (message: string) => string {
  const { t } = useTranslation('security');
  return useCallback((message: string) => {
    const code = message.trim();
    if (!ERROR_CODE.test(code)) return message;
    const labels: Record<string, string> = {
      device_offline: t('aiRisk.errors.device_offline'),
      agent_update_required: t('aiRisk.errors.agent_update_required'),
      approval_required: t('aiRisk.errors.approval_required'),
      rate_limited: t('aiRisk.errors.rate_limited'),
      invalid_input: t('aiRisk.errors.invalid_input'),
      not_found: t('aiRisk.errors.not_found'),
      tool_returned_error: t('aiRisk.errors.tool_returned_error'),
      rbac_denied: t('aiRisk.errors.rbac_denied'),
      agent_policy_denied: t('aiRisk.errors.agent_policy_denied'),
      kill_switch_engaged: t('aiRisk.errors.kill_switch_engaged'),
      external_tool_disabled: t('aiRisk.errors.external_tool_disabled'),
    };
    return labels[code] ?? humanizeFieldPath(code);
  }, [t]);
}
