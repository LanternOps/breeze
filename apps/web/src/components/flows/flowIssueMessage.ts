import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { TFunction } from 'i18next';
import type { FlowIssue } from '@breeze/shared';
import { refusedTargetFilterMessage } from '../filters/refusedTargetFilter';

/** Codes whose server message names the thing at fault (a tool, an event, a step id): kept beside the sentence. */
const NAMES_THE_CULPRIT = new Set<FlowIssue['code']>(['tool_not_found', 'event_unknown', 'duplicate_step_id', 'unknown_step_reference']);

/**
 * The reader's-language sentence for a validator issue (#12497). Keyed on the
 * issue's code, never on the English message. A `schema` issue has no finer code,
 * so it is told apart by its JSON pointer; `input_invalid` by the field it points
 * at. Anything unmapped (a new code, an unknown pointer) returns the server's own
 * message, so nothing is ever hidden.
 *
 * `detail` is the server's message, returned only for codes whose message names the
 * thing at fault (a tool, an event, a step id) that the sentence cannot.
 */
export function useDescribeFlowIssue(): (issue: FlowIssue) => { text: string; detail: string | null } {
  const { t } = useTranslation('flows');
  return (issue) => {
    const text = friendly(t, issue);
    return { text, detail: text !== issue.message && NAMES_THE_CULPRIT.has(issue.code) ? issue.message : null };
  };
}

/**
 * A step input that is missing or empty has no owner yet, so an ownership error on
 * the same pointer is noise (#12614). That covers `reference_not_owned` and the
 * notify-channel variant `notify_channel_not_owned`. An ownership issue that stands
 * alone, on its own pointer or with none, is always kept.
 */
const SHADOWABLE_OWNERSHIP_CODES = new Set<FlowIssue['code']>(['reference_not_owned', 'notify_channel_not_owned']);

export function dropShadowedIssues(issues: FlowIssue[]): FlowIssue[] {
  const invalid = new Set(issues.filter((i) => i.code === 'input_invalid' && i.pointer).map((i) => i.pointer));
  return issues.filter((i) => !(SHADOWABLE_OWNERSHIP_CODES.has(i.code) && i.pointer && invalid.has(i.pointer)));
}

function friendly(t: TFunction, issue: FlowIssue): string {
  const pointer = issue.pointer ?? '';
  switch (issue.code) {
    case 'schema':
      if (pointer === '/name') return t('flowEditor.validation.name');
      if (pointer === '/steps') return t('flowEditor.validation.steps');
      if (pointer === '/trigger/cron') return t('flowEditor.validation.cron');
      if (pointer === '/trigger/timezone') return t('flowEditor.validation.timezone');
      if (pointer === '/trigger/event') return t('flowEditor.validation.event');
      if (pointer.startsWith('/trigger/filter/')) return t('flowEditor.validation.eventFilter');
      if (pointer === '/trigger/orgResolver' || pointer.startsWith('/trigger/orgResolver/')) return t('flowEditor.validation.orgResolver');
      // Version 2 documents: a trigger is addressed by its place in the list.
      if (/^\/triggers\/\d+\/cron$/.test(pointer)) return t('flowEditor.validation.cron');
      if (/^\/triggers\/\d+\/timezone$/.test(pointer)) return t('flowEditor.validation.timezone');
      if (/^\/triggers\/\d+\/eventType$/.test(pointer)) return t('flowEditor.validation.event');
      if (/^\/triggers\/\d+\/filter(\/|$)/.test(pointer)) return t('flowEditor.validation.eventFilter');
      if (/^\/triggers\/\d+\/orgResolver(\/|$)/.test(pointer)) return t('flowEditor.validation.orgResolver');
      if (/^\/triggers\/\d+\/devicePath$/.test(pointer)) return t('flowEditor.validation.devicePath');
      if (pointer === '/quietPeriodMinutes') return t('flowEditor.validation.quietPeriod');
      // The list rules (count, one trigger per event, one webhook) point at the list, an item or its kind.
      if (pointer === '/triggers' || /^\/triggers\/\d+(\/kind)?$/.test(pointer)) return t('flowEditor.validation.triggers');
      break;
    case 'input_invalid':
      if (/\/input\/scriptId$/.test(pointer)) return t('flowEditor.validation.script');
      if (/\/input\/channelId$/.test(pointer)) return t('flowEditor.validation.channel');
      if (/\/input\/channelIds$/.test(pointer)) return t('flowEditor.validation.channels');
      if (/\/input\/title$/.test(pointer)) return t('flowEditor.validation.title');
      if (/\/input\/message$/.test(pointer)) return t('flowEditor.validation.message');
      if (/\/input\/parameters(\/|$)/.test(pointer)) return t('flowEditor.validation.parameters');
      if (/\/input\/(target|deviceIds|fromStep)(\/|$)/.test(pointer)) return t('flowEditor.validation.target');
      // A field with no sentence of its own (a document edited on the Document tab): never the validator's raw text.
      return t('flowEditor.validation.inputInvalid');
    case 'duplicate_step_id': return t('flowEditor.validation.duplicateStepId');
    case 'unknown_step_reference': return t('flowEditor.validation.unknownStepReference');
    case 'forward_reference': return t('flowEditor.validation.forwardReference');
    case 'event_unknown': return t('flowEditor.validation.eventUnknown');
    case 'tool_not_found': return t('flowEditor.validation.toolNotFound');
    case 'event_dispatch_not_durable': return t('enable.eventNotDurable');
    case 'notify_channel_not_owned': return t('flowEditor.validation.channelNotOwned');
    case 'reference_not_owned': return t('flowEditor.validation.referenceNotOwned');
    case 'device_not_owned': return t('flowEditor.validation.deviceNotOwned');
    case 'webhook_org_resolver_required': return t('flowEditor.validation.resolverRequired');
    case 'webhook_org_resolver_not_allowed': return t('flowEditor.validation.resolverNotAllowed');
    case 'document_too_large': return t('flowEditor.validation.documentTooLarge');
    case 'secret_in_document': return t('flowEditor.validation.secretInDocument');
    case 'target_filter_refused':
      if (issue.fields && issue.fields.length > 0) return refusedTargetFilterMessage(issue.fields);
      break;
    default:
      break;
  }
  return issue.message;
}
