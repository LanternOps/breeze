import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderHook } from '@testing-library/react';
import { SUPPORTED_LOCALES } from '@breeze/shared';
import { applyLocale } from '@/lib/i18n';
import { auditActionByRule } from './auditActionRule';
import { auditActionFilterOptions, useAuditActionFormatter, useAuditPrefixLabel } from './auditFormat';

interface AuditTexts {
  actions: Record<string, string>;
  commands: Record<string, string>;
  actionWords: { template: string; done: Record<string, string>; parts: Record<string, string> };
}
const auditOf = (locale: string) =>
  (JSON.parse(readFileSync(join(__dirname, '../locales', locale, 'admin.json'), 'utf-8')) as { audit: AuditTexts }).audit;

afterEach(() => applyLocale('en'));

async function inLocale(locale: Parameters<typeof applyLocale>[0]) {
  await applyLocale(locale);
  return {
    action: renderHook(() => useAuditActionFormatter()).result.current,
    prefix: renderHook(() => useAuditPrefixLabel()).result.current,
  };
}

describe('the rule for an action without a text of its own', () => {
  it.each([
    ['custom_field.create', 'Custom field: created'],
    ['api.post.contracts.:id.activate', 'Contract: activated'],
    ['api.post.orgs.:id.deliverables', 'Organization › Deliverable: submitted'],
    ['api.delete.orgs.:id.deliverables.:id', 'Organization › Deliverable: deleted'],
    ['config_policy.feature_link.update', 'Policy feature link: updated'],
    ['ticket_import.run_started', 'Ticket import run: started'],
    ['partner.organizationOrder.update', 'Partner › Organization order: updated'],
  ])('reads %s as "%s"', (action, text) => {
    expect(auditActionByRule(action)).toBe(text);
  });

  it('keeps apart what ran and what was started, and what is gone for good', () => {
    expect(auditActionByRule('action_intent.executed')).toBe('Action intent: executed');
    expect(auditActionByRule('cis.scan.trigger')).toBe('CIS › Scan: started');
    expect(auditActionByRule('device.permanent_delete')).toBe('Device: permanently deleted');
  });

  it('does not turn around what a request to delete did', () => {
    expect(auditActionByRule('api.delete.discovery.assets.:id.link')).toBe('Discovery › Asset › Link: deleted');
    expect(auditActionByRule('api.post.discovery.assets.:id.link')).toBe('Discovery › Asset: linked');
  });

  it('finds what was done at the start of the last part when the rest has a name', () => {
    expect(auditActionByRule('service_principal.rotate_key')).toBe('Service principal › Key: rotated');
    expect(auditActionByRule('accounting.payment.delete_unresolved')).toBe('Accounting › Payment › Delete unresolved');
  });

  // The API names a request without a code of its own after its route.
  describe('a route of the API', () => {
    it.each([
      // The last word of these is a thing and not what was done.
      ['api.put.software.download-policy', 'Software › Download policy: updated'],
      ['api.put.devices.download-policy', 'Device › Download policy: updated'],
      ['api.post.auth.accept-invite', 'Sign-in › Invitation acceptance: submitted'],
      ['api.post.invoices.:id.pay-link', 'Invoice › Payment link: submitted'],
      ['api.post.invoices.:id.reset-link', 'Invoice › Link reset: submitted'],
      ['api.post.enrollment-keys.:id.installer-link', 'Enrollment key › Installer link: submitted'],
      ['api.post.agents.:id.auto-update', 'Agent › Automatic update: submitted'],
      ['api.post.devices.:id.auto-update', 'Device › Automatic update: submitted'],
      ['api.post.auth.account-deletion-request', 'Sign-in › Account deletion request: submitted'],
      ['api.patch.auth.account-deletion-request.:id', 'Sign-in › Account deletion request: updated'],
      ['api.post.orgs.:id.trust-page.preview-token', 'Organization › Trust Center page › Preview token: submitted'],
      ['api.post.agents.:id.rotate-token', 'Agent › Token rotation: submitted'],
      ['api.post.audit-baselines.apply-requests', 'Audit baseline › Apply requests: submitted'],
      ['api.post.devices.link-groups', 'Linked device group: submitted'],
      ['api.patch.devices.link-groups.:id', 'Linked device group: updated'],
      ['api.post.ticket-imports.sources.:id.created-contacts', 'Ticket import source › Created contacts: submitted'],
      ['api.post.quotes.:id.schedule-send', 'Quote › Schedule send: submitted'],
      ['api.post.authenticator.register-grant', 'Authenticator › Register grant: submitted'],
      ['api.post.enrollment-keys.purge-expired', 'Enrollment key › Purge expired: submitted'],
      ['api.post.backup.storage-credentials.:id.confirm-disabled', 'Backup storage credential › Confirm disabled: submitted'],
      // To delete one of them says so.
      ['api.delete.devices.link-groups.:id', 'Linked device group: deleted'],
      ['api.delete.contracts.agreement-requests.:id', 'Contract › Agreement request: deleted'],
      ['api.delete.software-policies.:id', 'Software policy: deleted'],
      // What was done is a word of its own, or the start of a word that is no thing.
      ['api.post.discovery.assets.:id.link', 'Discovery › Asset: linked'],
      ['api.post.contracts.agreement-requests.:id.send', 'Contract › Agreement request: sent'],
      ['api.post.ticket-approval-requests.:id.cancel', 'Ticket approval request: cancelled'],
      ['api.post.devices.:id.agent-token.rotate', 'Device › Agent token: rotated'],
      ['api.post.device-groups.:id.devices.remove', 'Device group › Device: removed'],
      ['api.post.configuration-policies.:id.copy', 'Configuration policy: copied'],
      ['api.post.software.deployment-requests.preview', 'Software deployment request: previewed'],
      ['api.post.users.resend-invite', 'User: invited'],
      // A word of one code is not taken for two parts of a route.
      ['api.put.admin.partners.:id.entitlements', 'Administration › Partner entitlement: updated'],
      ['api.post.admin.partners.:id.trust', 'Administration › Partner › Trust: submitted'],
      // And the plain ones.
      ['api.post.software-policies', 'Software policy: submitted'],
      ['api.patch.software-policies.:id', 'Software policy: updated'],
      ['api.put.ai.script-policy', 'AI › Script policy: updated'],
      ['api.post.tickets.:id.approval-requests', 'Ticket approval request: submitted'],
      ['api.patch.device-groups.:id', 'Device group: updated'],
    ])('reads %s as "%s"', (action, text) => {
      expect(auditActionByRule(action)).toBe(text);
    });

    it('keeps the verb of a code that the API gives itself', () => {
      expect(auditActionByRule('dns.policy.update_domains')).toBe('DNS › Policy › Domain: updated');
      expect(auditActionByRule('service_principal.rotate_key')).toBe('Service principal › Key: rotated');
    });

    it('is German in German', async () => {
      const { action } = await inLocale('de-DE');
      expect(action('api.put.software.download-policy')).toBe('Software › Download-Richtlinie: aktualisiert');
      expect(action('api.post.invoices.:id.pay-link')).toBe('Rechnung › Zahlungslink: übermittelt');
    });
  });

  it('names the tool of an MCP call and claims no change from its name', async () => {
    const { action } = await inLocale('en');
    expect(action('mcp.tool.preview_configuration_change')).toBe('MCP tool: Preview a configuration change');
    expect(action('mcp.tool.get_flow_run')).not.toContain('executed');
  });

  it('does not take who did it, or why it was refused, for what it was done to', () => {
    expect(auditActionByRule('partner_sending_domain.admin_suspend')).toBe('Partner sending domain: suspended');
    expect(auditActionByRule('tenant.erasure.refused_legal_hold')).toBe('Tenant › Data erasure: refused (Legal hold)');
  });

  it('claims nothing was done when the action does not say so', () => {
    expect(auditActionByRule('ticket.merge.source')).toBe('Ticket › Merge › Source');
    expect(auditActionByRule('something.odd')).toBeNull();
    expect(auditActionByRule('constructor.toString')).toBeNull();
  });

  it('speaks German in German: own texts, the rule, commands and AI tools', async () => {
    const { action } = await inLocale('de-DE');
    expect(action('contact.update')).toBe('Kontakt aktualisiert');
    expect(action('audit_logs.export')).toBe('Audit-Protokoll exportiert');
    expect(action('custom_field.create')).toBe('Benutzerdefiniertes Feld: erstellt');
    expect(action('api.post.contracts.:id.activate')).toBe('Vertrag: aktiviert');
    expect(action('api.post.orgs.:id.deliverables')).toBe('Organisation › Leistung: übermittelt');
    expect(action('agent.command.restart_service')).toBe('Befehl in Warteschlange: Dienst neu starten');
    expect(action('ai.tool.query_devices')).not.toContain('Query devices');
  });

  it('names the options of the action filter in German', async () => {
    const { prefix } = await inLocale('de-DE');
    expect(prefix('device')).toBe('Gerät');
    expect(prefix('agent.command')).toBe('Agent-Befehl');
  });
});

describe('every action that the web names has a text in every language', () => {
  const en = auditOf('en');
  const keys = (texts: AuditTexts) => ({
    actions: Object.keys(texts.actions).sort(),
    commands: Object.keys(texts.commands).sort(),
    done: Object.keys(texts.actionWords.done).sort(),
    parts: Object.keys(texts.actionWords.parts).sort(),
  });

  it.each(SUPPORTED_LOCALES)('%s', async (locale) => {
    const texts = auditOf(locale);
    expect(keys(texts)).toEqual(keys(en));
    const all = [texts.actions, texts.commands, texts.actionWords.done, texts.actionWords.parts].flatMap((node) => Object.entries(node));
    expect(all.filter(([, text]) => !text.trim())).toEqual([]);
    expect(texts.actionWords.template).toContain('{subject}');
    expect(texts.actionWords.template).toContain('{done}');
    expect(texts.actions['agent.command.*']).toContain('{command}');

    // And they are what the page shows, not only what the file holds.
    const { action } = await inLocale(locale);
    for (const code of Object.keys(en.actions)) expect(action(code), code).toBe(texts.actions[code]);
  });

  it('has a German name for each group of the action filter, or the same word', async () => {
    const { prefix } = await inLocale('de-DE');
    const asCode = (text: string) => text.toLowerCase().replace(/[ -]/g, '_');
    const same = auditActionFilterOptions().filter((option) => asCode(prefix(option)) === option.replace('.', '_'));
    // Reviewed: German uses these words too.
    expect(same).toEqual(['agent', 'audit', 'backup', 'edr', 'huntress', 'mcp', 'monitor', 'oauth', 'partner', 'partner_api', 'patch', 'pax8', 'software', 'terminal', 'ticket', 'unifi', 'webhook', 'wisp']);
  });
});
