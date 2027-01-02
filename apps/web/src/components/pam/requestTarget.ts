import type { TFunction } from 'i18next';
import { i18n } from '@/lib/i18n';
import { approvalToolName } from '../approvals/approvalToolName';
import { FLOW_KEYS, type ElevationRequest } from './types';

/** What a request asks for, in words: the program, or the AI tool by the name that Action approvals gives it. */
export function requestTarget(t: TFunction, r: ElevationRequest): string {
  if (r.flowType !== 'ai_tool_action') return r.targetExecutablePath ?? t('security:pamWords.elevation');
  return r.toolName
    ? approvalToolName(t, i18n, { tool: r.toolName, members: [] })
    : t(/* i18n-dynamic */ FLOW_KEYS.ai_tool_action);
}

/** The same for the exported file, whose columns hold plain values in every language. */
export function plainRequestTarget(r: ElevationRequest): string {
  if (r.flowType === 'ai_tool_action') return r.toolName ?? 'AI tool action';
  return r.targetExecutablePath ?? 'Elevation';
}
