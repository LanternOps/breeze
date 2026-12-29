import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

export default defineConfig({
  site: 'https://docs.breezermm.com',
  redirects: {
    '/features/alert-templates': { status: 301, destination: '/features/monitors/' },
    '/features/browser-security': { status: 301, destination: '/features/software-inventory/' },
    '/features/service-monitoring': { status: 301, destination: '/features/monitors/' },
  },
  integrations: [
    starlight({
      title: 'Breeze RMM',
      logo: {
        src: './src/assets/logo.svg',
        alt: 'Breeze RMM',
      },
      favicon: '/favicon.svg',
      customCss: ['./src/styles/custom.css'],
      components: {
        // Site-wide CTA that points docs readers back to the product.
        Banner: './src/components/DocsCTABanner.astro',
        // Adds JSON-LD (Organization on every page, Article on content pages).
        Head: './src/components/Head.astro',
      },
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/LanternOps/breeze' },
      ],
      lastUpdated: true,
      editLink: {
        baseUrl: 'https://github.com/LanternOps/breeze/edit/main/apps/docs/',
      },
      sidebar: [
        {
          label: 'Getting Started',
          items: [{ autogenerate: { directory: 'getting-started' } }],
        },
        {
          label: 'Deployment',
          items: [{ autogenerate: { directory: 'deploy' } }],
        },
        {
          label: 'Contributing',
          items: [{ autogenerate: { directory: 'contributing' } }],
        },
        {
          label: 'Agent',
          items: [{ autogenerate: { directory: 'agents' } }, { slug: 'features/watchdog' }],
        },
        {
          label: 'Migration',
          items: [{ autogenerate: { directory: 'migration' } }],
        },
        {
          label: 'Security Architecture',
          items: [{ autogenerate: { directory: 'security' } }],
        },
        {
          label: 'Features',
          items: [
            {
              label: 'Remote Management',
              items: [
                { slug: 'features/remote-access' },
                { slug: 'features/end-user-experience' },
                { slug: 'features/breeze-assist-for-end-users' },
                { slug: 'features/endpoint-messaging', badge: { text: 'Beta', variant: 'caution' } },
                { slug: 'features/scripts' },
                { slug: 'scripts/stopping-a-running-script' },
                { slug: 'features/automations' },
                { slug: 'features/flows' },
                { slug: 'features/playbooks', badge: { text: 'Beta', variant: 'caution' } },
                { slug: 'features/deployments' },
                { slug: 'features/system-tools' },
                { slug: 'features/maintenance-windows' },
              ],
            },
            {
              label: 'Patching & Software',
              items: [
                { slug: 'features/patch-management' },
                { slug: 'features/update-rings' },
                { slug: 'features/vendor-updates' },
                { slug: 'features/software-inventory' },
                { slug: 'features/software-policies' },
              ],
            },
            {
              label: 'Security & Compliance',
              items: [
                { slug: 'features/security' },
                { slug: 'features/vulnerability-management' },
                { slug: 'features/pam', badge: { text: 'Beta', variant: 'caution' } },
                { slug: 'features/cis-hardening' },
                { slug: 'features/audit-baselines' },
                { slug: 'features/dns-security' },
                { slug: 'features/edr-integrations' },
                { slug: 'features/edr-provider-framework', badge: { text: 'Beta', variant: 'caution' } },
                { slug: 'features/incident-response', badge: { text: 'Beta', variant: 'caution' } },
                { slug: 'features/network-isolation' },
                { slug: 'features/sensitive-data' },
                { slug: 'features/peripheral-control', badge: { text: 'Beta', variant: 'caution' } },
                { slug: 'features/user-risk', badge: { text: 'Beta', variant: 'caution' } },
                { slug: 'features/management-posture' },
                { slug: 'features/user-sessions' },
              ],
            },
            {
              label: 'Service Desk',
              items: [{ slug: 'features/ticketing' }, { slug: 'features/ticket-customer-approval' }, { slug: 'features/ticket-import' }],
            },
            {
              label: 'Billing & Invoicing',
              items: [
                { slug: 'features/product-catalog' },
                { slug: 'features/rates' },
                { slug: 'features/invoices' },
                { slug: 'features/quotes' },
                { slug: 'features/contracts' },
                { slug: 'features/agreements' },
                { slug: 'features/online-payments' },
              ],
            },
            {
              label: 'Backup & Recovery',
              items: [{ autogenerate: { directory: 'backup' } }],
            },
            {
              label: 'Monitoring & Alerting',
              items: [
                { slug: 'features/alerts' },
                { slug: 'features/monitors' },
                { slug: 'features/network-monitors' },
                { slug: 'features/hardware-monitoring' },
                { slug: 'features/workload-inventory' },
                { slug: 'features/time-sync' },
                { slug: 'features/performance-metrics' },
                { slug: 'features/disk-space-over-time' },
                { slug: 'features/network-connections' },
                { slug: 'features/snmp' },
                { slug: 'features/printer-supplies' },
                { slug: 'features/bandwidth-monitoring' },
                { slug: 'features/network-baselines' },
                { slug: 'features/network-intelligence' },
                { slug: 'features/discovery' },
                { slug: 'features/network-topology', badge: { text: 'Beta', variant: 'caution' } },
                { slug: 'features/ip-history' },
                { slug: 'features/boot-performance' },
                { slug: 'features/reliability' },
                { slug: 'features/change-tracking' },
                { slug: 'features/filesystem-analysis' },
                { slug: 'features/log-shipping' },
                { slug: 'features/event-log-forwarding' },
                { slug: 'features/agent-diagnostics' },
              ],
            },
            {
              label: 'AI',
              items: [
                { slug: 'features/ai' },
                { slug: 'features/breeze-ai' },
                { slug: 'features/wisp', badge: { text: 'Beta', variant: 'caution' } },
                {
                  label: 'The workers',
                  items: [
                    { slug: 'features/ai-agents' },
                    { slug: 'features/ai-analysis-runs', badge: { text: 'Beta', variant: 'caution' } },
                    { slug: 'features/ai-tasks' },
                    { slug: 'features/ai-impact' },
                    { slug: 'features/fleet-hygiene' },
                  ],
                },
                {
                  label: 'Governance',
                  items: [
                    { slug: 'features/approval-security' },
                    { slug: 'features/bring-your-own-llm-key' },
                    { slug: 'features/tool-sources' },
                    { slug: 'features/ai-script-authoring', badge: { text: 'Beta', variant: 'caution' } },
                    { slug: 'features/diagnostic-file-access' },
                    { slug: 'features/ai-usage-chargeback' },
                  ],
                },
                {
                  label: 'For other people',
                  items: [
                    { slug: 'features/ai-for-office', badge: { text: 'Beta', variant: 'caution' } },
                    { slug: 'features/mcp-server' },
                    { slug: 'agents/helper' },
                  ],
                },
                {
                  label: 'Reference',
                  items: [
                    { slug: 'features/ai-tools' },
                    { slug: 'features/script-ai', badge: { text: 'Beta', variant: 'caution' } },
                    { slug: 'features/ml-insights' },
                    { slug: 'features/ai-computer-control' },
                  ],
                },
              ],
            },
            {
              label: 'Fleet & Configuration',
              items: [
                { slug: 'features/devices' },
                { slug: 'features/device-groups' },
                { slug: 'features/linked-profiles' },
                { slug: 'features/tags' },
                { slug: 'features/custom-fields' },
                { slug: 'features/configuration-policies' },
                { slug: 'features/policy-management' },
                { slug: 'features/onedrive-helper' },
                { slug: 'features/warranty-tracking' },
                { slug: 'features/notifications' },
                { slug: 'features/reports' },
              ],
            },
            {
              label: 'Platform',
              items: [
                { slug: 'features/integrations' },
                {
                  label: 'Integration Connectors',
                  items: [
                    { slug: 'features/psa-integrations' },
                    { slug: 'features/identity-integrations', badge: { text: 'Beta', variant: 'caution' } },
                    { slug: 'features/distributor-integrations' },
                    { slug: 'features/accounting-integrations' },
                    { slug: 'features/unifi-integration' },
                  ],
                },
                { slug: 'features/identity-console' },
                { slug: 'features/webhooks' },
                { slug: 'features/extensions', badge: { text: 'Beta', variant: 'caution' } },
                { slug: 'features/community-ecosystem' },
                { slug: 'features/branding' },
                { slug: 'features/portal' },
                { slug: 'features/portal-microsoft-sign-in' },
                { slug: 'features/portal-google-sign-in' },
                { slug: 'features/portal-domain-verification' },
                { slug: 'features/portal-self-registration' },
                { slug: 'features/portal-directory-deprovisioning' },
                { slug: 'features/portal-entra-scim' },
                { slug: 'features/setup-wizard' },
                { slug: 'features/mobile' },
              ],
            },
          ],
        },
        {
          label: 'Migrating to Breeze',
          items: [{ autogenerate: { directory: 'migration' } }],
        },
        {
          label: 'Monitoring',
          items: [
            { slug: 'monitoring/alerts' },
            { slug: 'monitoring/database-storage' },
            { slug: 'monitoring/health' },
            { slug: 'monitoring/stack' },
          ],
        },
        {
          label: 'Reference',
          items: [{ autogenerate: { directory: 'reference' } }],
        },
      ],
    }),
  ],
});
