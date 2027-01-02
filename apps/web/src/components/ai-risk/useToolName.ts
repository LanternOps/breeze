import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatToolName } from '../../lib/utils';
import { catalogToolLabel } from '../settings/aiAgents/catalogLabels';

/**
 * The name of a tool in the language of the page, as the agent builder and the approvals call it. A tool
 * without a name there (an event or a call can come from outside the builder) gets its own words and is no
 * missing text.
 */
export function useToolName(): (tool: string) => string {
  const { t, i18n } = useTranslation('settings');
  return useCallback(
    (tool) => (i18n.exists(`settings:aiAgentsPage.catalog.tools.${tool}`) ? catalogToolLabel(t, tool) : formatToolName(tool)),
    // `t` is a new one for another language.
    [t, i18n],
  );
}
