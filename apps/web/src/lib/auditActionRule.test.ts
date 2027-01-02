import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderHook } from '@testing-library/react';
import { SUPPORTED_LOCALES, type LocalePreference } from '@breeze/shared';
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

async function inLocale(locale: LocalePreference) {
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
    expect(same).toEqual(['agent', 'audit', 'backup', 'mcp', 'monitor', 'oauth', 'partner', 'partner_api', 'patch', 'software', 'terminal', 'ticket', 'unifi', 'wisp']);
  });
});
