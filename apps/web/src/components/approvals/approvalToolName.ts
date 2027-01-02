import type { i18n as I18n, TFunction } from 'i18next';
import { formatToolName } from '@/lib/utils';
import { catalogActionLabel, catalogToolLabel, sentenceCase } from '../settings/aiAgents/catalogLabels';
import type { PendingApproval } from './approvalGrouping';

/**
 * What the requests of a group do, in words: "Manage patches: Install a patch".
 * All of its requests have the same tool and the same operation. Only for the
 * eye and the ear: the key of the group stays what it is and what is sent.
 * The names are those of the agent builder. A tool without one there (a request
 * can come from outside the builder) gets its own words and is no missing text.
 */
export function approvalToolName(t: TFunction, i18n: Pick<I18n, 'exists'>, group: { tool: string; members: readonly PendingApproval[] }): string {
  const { actionToolName, action } = group.members[0] ?? { actionToolName: group.tool, action: null };
  const named = (key: string) => i18n.exists(`settings:aiAgentsPage.catalog.${key}`);
  const tool = named(`tools.${actionToolName}`) ? catalogToolLabel(t, actionToolName) : formatToolName(actionToolName);
  if (!action) return tool;
  return `${tool}: ${named(`actions.${actionToolName}.${action}`) ? catalogActionLabel(t, actionToolName, action) : sentenceCase(action)}`;
}
