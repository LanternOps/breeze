import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Source-level checks that each Beta feature surface carries the shared
// MaturityBadge, and that GA siblings on the same surface do not. Render
// harnesses for these components are heavy; the existing component suites
// still render every one of them, so a badge that broke a role or accessible
// name would fail there.
const WEB_SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel: string) => readFileSync(join(WEB_SRC, 'components', rel), 'utf-8');

const badgeRe = (key: string) => new RegExp(`<MaturityBadge[^>]*feature=["']${key}["']`);

function expectBadge(file: string, key: string) {
  expect(read(file), `${file} should badge ${key}`).toMatch(badgeRe(key));
}

describe('Beta placements (integrations, remote access, settings)', () => {
  it('integrations nav maps only edr, m365 and google to a feature', () => {
    const src = read('integrations/IntegrationsPage.tsx');
    const block = /NAV_FEATURE[^=]*=\s*{([^}]*)}/s.exec(src)?.[1] ?? '';
    expect(block).toMatch(/\bedr:\s*["']edr_framework["']/);
    expect(block).toMatch(/\bm365:\s*["']m365["']/);
    expect(block).toMatch(/\bgoogle:\s*["']google_workspace["']/);
    for (const other of ['sentinelone', 'huntress', 'psa', 'backup']) {
      expect(block).not.toMatch(new RegExp(`\\b${other}\\s*:`));
    }
    expect(src).toContain('variant="tag"');
  });

  it('badges the EDR, Microsoft 365 and Google Workspace panels', () => {
    expectBadge('integrations/EdrProvidersIntegration.tsx', 'edr_framework');
    expectBadge('integrations/M365Integration.tsx', 'm365');
    expectBadge('integrations/GoogleWorkspaceIntegration.tsx', 'google_workspace');
  });

  it('badges Axcient and Dropsuite per provider, never Cove or the whole panel', () => {
    const forms = read('integrations/backupProviderForms.ts');
    expect(forms).toMatch(/maturityFeature:\s*["']backup_provider_axcient["']/);
    expect(forms).toMatch(/maturityFeature:\s*["']backup_provider_dropsuite["']/);
    const cove = /const COVE_FORM[\s\S]*?\n};/.exec(forms)?.[0] ?? '';
    expect(cove).toContain('provider: "cove"');
    expect(cove).not.toContain('maturityFeature');
    expect(read('integrations/BackupProviderConnectionCard.tsx')).toMatch(
      /form\.maturityFeature[\s\S]*<MaturityBadge[^>]*feature={form\.maturityFeature}/,
    );
    expect(read('integrations/BackupProvidersIntegration.tsx')).not.toContain('MaturityBadge');
  });

  it('badges only the Xero accounting card and panel', () => {
    expectBadge('integrations/AccountingProviderCards.tsx', 'accounting_xero');
    expect(read('integrations/AccountingProviderCards.tsx')).toMatch(/p\.id === ['"]xero['"]/);
    expectBadge('integrations/AccountingConnectionPanel.tsx', 'accounting_xero');
    expect(read('integrations/AccountingConnectionPanel.tsx')).toMatch(/provider === ['"]xero['"]/);
  });

  it('badges ticketing, queue, network proxy, endpoint messages and update policy', () => {
    expectBadge('settings/InboundEmailCard.tsx', 'email_to_ticket');
    expectBadge('tickets/InboundReviewQueue.tsx', 'email_to_ticket');
    expect(read('psa/PsaAlertTicketingCard.tsx').match(/feature="psa_alert_tickets"/g)).toHaveLength(2);
    expectBadge('settings/PartnerRemoteAccessTab.tsx', 'proxy_dedicated_origin');
    expectBadge('endpointMessages/EndpointMessagesPage.tsx', 'endpoint_messages');
    expectBadge('settings/PartnerDefaultsTab.tsx', 'agent_update_policy');
    expectBadge('settings/AgentVersionPinSelectors.tsx', 'agent_update_policy');
  });

  it('badges only the sign-in screen option and login window', () => {
    expectBadge('remote/SessionPickerModal.tsx', 'remote_prelogin');
    // the fallback row and an agent-listed sign-in row; never a user session row
    expect(read('remote/SessionPickerModal.tsx').match(/<MaturityBadge/g)).toHaveLength(2);
    expect(read('remote/SessionPickerModal.tsx')).toMatch(/s\.signInScreen && <MaturityBadge/);
    expect(read('remote/ConnectDesktopButton.tsx')).toMatch(/status === 'loginWindow' && <MaturityBadge feature="remote_prelogin"/);
    expectBadge('remote/ConnectDesktopButton.tsx', 'remote_prelogin');
  });

  it('chooses the OS desktop key through maturityForOs on both desktop surfaces', () => {
    for (const file of ['remote/RemoteToolsPage.tsx', 'devices/DeviceInfoTab.tsx']) {
      const src = read(file);
      expect(src, file).toContain('maturityForOs');
      expect(src, file).toContain('MaturityBadge');
    }
  });

  it('leaves files owned by other parts untouched', () => {
    for (const file of ['psa/PsaConnectionsPage.tsx', 'settings/PartnerSecurityTab.tsx']) {
      expect(read(file), file).not.toContain('MaturityBadge');
    }
  });
});
