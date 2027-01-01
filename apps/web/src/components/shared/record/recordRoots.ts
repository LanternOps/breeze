/**
 * Every page of one object, and every `[param]` route that is not one.
 *
 * `lib/__tests__/record-pages-use-record-layout.test.ts` holds this list to the
 * routes in `pages/`: a new `[param]` route is registered here on one side or
 * the other, and a record's root uses the shared layout.
 */
export interface RecordRoot {
  /** The object, in the singular. */
  object: string;
  /** The page file, relative to `pages/`, without `.astro`. */
  route: string;
  /** The component that draws the record, relative to `src/`. */
  root: string;
  /** Set for a record that keeps its own body and uses the header, states and facts only. */
  variant?: string;
}

export const RECORD_ROOTS: readonly RecordRoot[] = [
  { object: 'site', route: 'sites/[id]', root: 'components/sites/record/SiteRecordPage.tsx' },
  { object: 'organization', route: 'organizations/[id]', root: 'components/organizations/record/OrganizationRecordPage.tsx' },
  { object: 'device', route: 'devices/[id]', root: 'components/devices/DeviceDetailPage.tsx' },
  { object: 'flow', route: 'flows/[id]', root: 'components/flows/FlowDetailPage.tsx' },
  { object: 'ticket', route: 'tickets/[id]', root: 'components/tickets/TicketWorkbench.tsx', variant: 'two panes inside the queue' },
  {
    object: 'configuration policy',
    route: 'configuration-policies/[id]',
    root: 'components/configurationPolicies/ConfigPolicyDetailPage.tsx',
    variant: 'a feature rail in place of tabs',
  },
  { object: 'network asset', route: 'devices/network/[id]', root: 'components/devices/NetworkDeviceDetailPage.tsx' },
  { object: 'alert', route: 'alerts/[id]', root: 'components/alerts/AlertDetailPage.tsx', variant: 'its sections one below the other, none behind a tab' },
  {
    object: 'script proposal',
    route: 'ai-script-proposals/[proposalId]',
    root: 'components/scripts/ScriptProposalDetail.tsx',
    variant: 'its sections one below the other, none behind a tab',
  },
  { object: 'flow run', route: 'flows/runs/[runId]', root: 'components/flows/FlowRunPage.tsx', variant: 'its steps are the whole page, with no tabs' },
  { object: 'audit baseline', route: 'audit-baselines/[id]', root: 'components/auditBaselines/BaselineDetailPage.tsx' },
  { object: 'security incident', route: 'incidents/[id]', root: 'components/incidents/IncidentDetailPage.tsx' },
  { object: 'invoice', route: 'billing/invoices/[id]', root: 'components/billing/InvoiceWorkspace.tsx' },
  { object: 'quote', route: 'billing/quotes/[id]', root: 'components/billing/quotes/QuoteWorkspace.tsx' },
  {
    object: 'contract',
    route: 'contracts/[id]',
    root: 'components/contracts/ContractWorkspace.tsx',
    variant: 'its sections one below the other, or the form that edits them, none behind a tab',
  },
  {
    object: 'account deletion request',
    route: 'admin/account-deletion-requests/[id]',
    root: 'components/admin/AccountDeletionRequestDetail.tsx',
    variant: 'its sections one below the other, none behind a tab',
  },
  { object: 'AI agent run', route: 'ai-agents/runs/[id]', root: 'components/aiAgents/RunDetailPage.tsx', variant: 'its sections one below the other, none behind a tab' },
  { object: 'operator task', route: 'operator/tasks/[taskId]', root: 'components/aiOperator/OperatorTaskDetail.tsx' },
  { object: 'tool source', route: 'settings/tool-sources/[id]', root: 'components/toolSources/ToolSourceDetail.tsx', variant: 'its tools are the whole page, with no tabs' },
];

export type NotARecordReason = 'editor' | 'list' | 'tool' | 'redirect' | 'signed out';

/** `[param]` routes that are not records, by route. */
export const NOT_RECORDS: Readonly<Record<string, NotARecordReason>> = {
  // Create or change one object: a form with one Save.
  'agreements/templates/[id]': 'editor',
  'alerts/monitors/[id]': 'editor',
  'flows/[id]/edit': 'editor',
  'jobs/[id]': 'editor',
  'reports/[id]/edit': 'editor',
  'reports/series/[id]': 'editor',
  'scripts/[id]': 'editor',
  'settings/organizations/[id]': 'editor',
  // Many of something, narrowed by the parameter.
  'admin/users/[id]/devices': 'list',
  'scripts/[id]/executions': 'list',
  // A chat, a remote session, or a page an extension draws.
  'ai/wisp/thread/[threadId]': 'tool',
  'extensions/[name]/[...path]': 'tool',
  'remote/desktop/[deviceId]': 'tool',
  'remote/files/[deviceId]': 'tool',
  'remote/proxy/[tunnelId]': 'tool',
  'remote/terminal/[deviceId]': 'tool',
  'remote/vnc/[tunnelId]': 'tool',
  // Old addresses.
  'alerts/rules/[id]': 'redirect',
  'automations/[id]': 'redirect',
  'policies/[id]': 'redirect',
  'settings/alert-templates/[id]': 'redirect',
  'settings/organizations/[id]/billing': 'redirect',
  'settings/sites/[id]': 'redirect',
  // Outside the console.
  'login/[slug]': 'signed out',
  'verify/[token]': 'signed out',
};
