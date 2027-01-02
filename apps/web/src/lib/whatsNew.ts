/** One release's "what's new" content, bundled with the web build. */
export interface WhatsNewEntry {
  /** Exact release version, e.g. "0.105.0". Compared with semverCompare. */
  version: string;
  /** ISO date, e.g. "2026-08-12". */
  date: string;
  /** One-line headline. */
  title: string;
  /** 2–5 short bullets. */
  highlights: string[];
  /** Optional deep link (docs / release notes). */
  learnMoreUrl?: string;
}

/**
 * Newest-first. Authored per release alongside the release-notes flow.
 * Entry content is English-only in v1 (see spec non-goals).
 */
export const WHATS_NEW_ENTRIES: WhatsNewEntry[] = [
  {
    version: '0.135.0',
    date: '2026-12-30',
    title: 'A shorter menu with your own pins, a search for pages and tabs, and alerts that say when a device is offline',
    highlights: [
      'The left menu starts with the pages you use every day, then your own pins (up to 8), then six areas. Alerts and Tickets show how many wait. Everyone starts with Scripts, Remote Access and Patches pinned, and you can change that.',
      'Search (Ctrl+K or Cmd+K) finds pages and tabs by the words people use for them, and opens the right tab.',
      'Alerts of a device that is offline say so and show when it was last seen. Filter by Not checked while offline and resolve them together; one whose device is back stays open.',
      'Organizations, patches, scripts, software, flows and monitors have the same filter bar, and a copied link opens the same view. A number on the Analytics page opens the list behind it.',
      'On the page of a network device, Open Web UI is offered only for web pages that the network scan found, and a page that does not load says why.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.134.0',
    date: '2026-12-27',
    title: 'Remove software from many devices, a page for each site, and patches that wait when you defer them',
    highlights: [
      'In Software Inventory, choose Remove from devices to uninstall an application from up to 500 devices at once and follow the state of each. Offline devices follow when they check in, for up to 7 days. Keep removing uninstalls the application again whenever it is found.',
      'A deferred patch now waits until its date, or until somebody decides, also on computers that are offline with an install already queued. Patches you deferred earlier start to wait too, so filter the patch list by Deferred and go through it once.',
      'Global search opens an organization, a site or a ticket directly. Each site has its own page, and from its Overview you open the alerts, tickets, software and printers of that site.',
      'Connect from any row of the Devices list, and tick devices to lock their screens (Windows and Linux, with this release’s agent). Scripts, monitors, flows and backup jobs can be ticked and changed together, and the result says what was skipped and why.',
      'Remote desktop clicks land on the exact pixel on Windows, also on a second display and on an elevation prompt. After a short network cut the current picture comes back. Needs this release’s agent and viewer.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.133.0',
    date: '2026-12-17',
    title: 'A new Devices list, ticket reply notifications and reviewed device groups',
    highlights: [
      'The Devices list now loads one page at a time instead of your whole fleet, and filters, sorts and searches across every device you can see. Select all matching picks every device the filter finds, and a copied link opens the same view. For this release the old list is still there under More actions → Use the classic list.',
      'When a customer replies to a ticket by email or in the portal, the technician assigned to it gets a notification. Filter tickets by Unread replies or Waiting for technician, and see whether the requester, a technician or the AI assistant wrote each message.',
      'Device groups whose rules use details a computer reports about itself, such as its hostname or tags, can now be targets for scripts, automations and policies. Choose the group on the Devices list and admit the devices it may run on. Until you do, it runs on none.',
      'On the Compliance tab of the Patches page, tick devices or select all matching, then scan them or install their approved patches. An install takes up to 100 devices at a time.',
      'Start chat replaces the Chat tab on a device. It opens a ticket that the person answers in Breeze Assist, so Breeze Assist requests have to be turned on first; they are off by default. Send message still works without them.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.132.0',
    date: '2026-12-10',
    title: 'Disk space over time, printer supplies, device groups and a new Breeze Assist',
    highlights: [
      'Each device’s Performance tab has a Storage card with every drive’s daily history and the date it will be full. Analytics → Capacity lists the drives across your customers that will fill soonest, and the optional Disk projected to fill monitor warns you ahead of time.',
      'See toner levels, run-out estimates and page counts for your monitored network printers on the new Printers page. Filter to low supplies and export to CSV.',
      'Save a Devices list filter as a device group from the new Groups menu, and refresh a dynamic group to see its current members. Partner-wide automations and script runs can now target your MSP’s device groups.',
      'Breeze Assist has a Home screen with your logo and colors, a This computer tab with the details your technicians ask for, your own tray icon, and your support phone and email. Needs this release’s agent and Breeze Assist.',
      'Revealing a disk encryption recovery key or creating recovery codes now asks for your second factor, and saving or turning on a Job that runs a script needs permission to run scripts.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.131.0',
    date: '2026-11-28',
    title: 'Configuration policy redesign, endpoint chat, a flow editor and a new device header',
    highlights: [
      'Configuration policies show where they apply and where a more specific policy outranks each feature. Change targets with one Apply that counts the devices added and removed, and copy a policy to another organization or your MSP. New policies start inactive until you Activate them and choose where they apply.',
      'Send a message to the person signed in at a Windows computer’s console, or open a live chat from the device’s new Chat tab. Turn on Endpoint messaging in the Breeze Assist policy first; needs agent and Breeze Assist 0.128.0 or later.',
      'Build flows by hand in the new flow editor; Flows is still a preview. Flows and Jobs now share one Automations entry in the sidebar, and New job works again while Flows is on.',
      'The device page header shows model, serial, LAN IP, contact, warranty and rack placement at a glance. Edit a device’s name, tags and purchase date on its Details tab.',
      'Disconnect a SentinelOne or Huntress integration from its panel, mark a secret script parameter as optional, and type a folder path straight into the remote file browser.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.130.0',
    date: '2026-11-20',
    title: 'Ticket import, reinstall reattach, portal SCIM and remote desktop fixes',
    highlights: [
      'Move tickets in from Zammad with a guided import wizard: connect, check a dry run, then cut over. Imported tickets carry an Imported chip and filter.',
      'Reattach a reinstalled computer to its existing device record from the Unassigned Devices dialog or the possible-replacement banner.',
      'Create and remove customer portal accounts from Microsoft Entra with SCIM, under Portal → Sign-in & registration.',
      'Remote desktop follows a resolution change mid-session, the clipboard pastes whichever side changed last, and session history says why each session ended. Needs this release’s agent and Breeze Viewer.',
      'AI chat offers Try again on a failed reply, and can notify you in the browser when a reply is ready or needs your approval.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.129.0',
    date: '2026-11-14',
    title: 'Ticket triage board, backup destination alerts and security hardening',
    highlights: [
      'Work tickets on a triage board and open one in a focus view without leaving the workspace.',
      'Get notified when a backup destination keeps failing.',
      'See background work at a glance on the new System Health tab.',
      'Set a tool profile and context window for each AI model.',
      'Security hardening across sign-in, backup and remote access. Local backup destinations must now be private to the agent, and network shares are no longer supported as local destinations: read the upgrade notes before updating agents.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.128.0',
    date: '2026-11-10',
    title: 'Customer portal sign-up options, Wisp check-ins and standing instructions',
    highlights: [
      'Give contacts portal access from the Contacts list, one at a time or in bulk, and review access requests in one queue.',
      'Verify customer domains and choose how each organization signs in to the portal. Sign in with Microsoft is available where configured.',
      'Wisp can schedule check-ins, wait for an event, and follow standing instructions you give it in chat.',
      'Upload an installer once to a partner-wide software package and use it across every organization.',
      'Add an authenticator app as a backup next to your passkey.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.127.0',
    date: '2026-11-07',
    title: 'Backup browsing at any size, SLA reports, smarter alerts and AI approvals',
    highlights: [
      'Browse, search and restore single folders from any cloud backup snapshot, even very large ones.',
      'See running backups live on the device page, with a plain reason when a backup fails.',
      'New SLA performance report you can schedule and deliver to customers.',
      'Set alert re-arm and auto-resolve defaults once for the partner or an organization.',
      'Ask Breeze AI to run patch plans, check backups and manage org settings, with approvals.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.126.0',
    date: '2026-11-03',
    title: 'Alerts that reach your PSA, device groups across every organization, and Jobs moving to Flows',
    highlights: [
      'Partner administrators can create All organizations webhooks with a richer alert payload and retries for about 21 hours. A ConnectWise Manage connection can now open, update and close a ticket for each qualifying alert (opt-in per connection), and alert pages show the linked tickets.',
      'Create dynamic device groups that span every organization and assign them from partner configuration policies. Group rules can match software version and vendor, and the Devices list adds CSV export, a warranty column and filter, and bulk Add to group / Remove from group.',
      'Microsoft 365 and Google Workspace backups from NinjaOne SaaS Backup (Dropsuite) now appear next to Cove in backup health, the portal and reports. SaaS backup failures raise organization-level alerts that flow through notifications and automations.',
      'Flows are now on by default and new jobs open there. The Jobs page shows how each existing job would convert, compares the draft flow against the running job before you switch, and keeps the job’s webhook URL working afterwards.',
      'Breeze AI can now deploy software, generate contract invoices and sync them to QuickBooks or Xero, and manage Pax8 subscriptions and orders. Invoices, accounting pushes and Pax8 orders need a second person’s approval.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.125.0',
    date: '2026-10-27',
    title: 'Agreements clients sign without a quote, ticket merge and routing, and update rings that decide Windows feature updates',
    highlights: [
      'Send any agreement for signature from Agreements, an organization’s Billing tab or a contract. Clients sign on a public page or in the portal’s new Agreements page, everyone gets the signed copy with a signature certificate, and you can remind, void or let it expire automatically.',
      'Merge duplicate tickets into one, give SLAs business hours and holidays (a partner default with an organization override), and add routing rules that set the category, priority, status or assignee on new tickets.',
      'Update rings now decide Windows feature updates: block them (the default), allow the newest release, or pin devices to one such as Windows 11 25H2. Needs this release’s agent.',
      'Software versions can run pre- and post-install scripts and ship as zip packages, and Control D and NextDNS can be added from Software → Catalog → Built-in packages. A new Detection Rules page under Security manages YARA rule sets, and Sweep now runs them across many devices at once.',
      'AI conversations move between the side panel and the full-page Breeze AI chat with their history, and dashboard numbers now open the filtered lists they count. Breeze Assist no longer crash-loops on an old WebView2 runtime, and the remote-support consent prompt now defaults to Deny.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.124.0',
    date: '2026-10-19',
    title: 'A fuller Trust Center, connection health alerts, and Huntress and SentinelOne deployed from policy',
    highlights: [
      'Trust Center pages gain declared controls with yearly expiry, documents customers can request, framework views, subprocessors and an FAQ. A partner-wide template, a signed attestation, a website embed and questionnaire export round them out, and customers can edit the draft from the portal while you keep publishing.',
      'A Connection Health panel on Integrations lists every broken integration with a fix link, including failing webhooks and stalled syncs. Admins who can fix an incident get one daily digest email. Notices to customer admins are opt-in.',
      'Turn on Huntress or SentinelOne in a configuration policy’s Security Agents tab to deploy it with each organization’s own keys, then track per-device coverage and gaps. With this release’s agent, Windows devices also take a System Restore checkpoint before patches, scripts and software installs.',
      'A new AI data & privacy setting controls whether AI can read device files (user profile folders are excluded by default) and how long AI tool outputs are kept. Microsoft 365 password resets and account disables now need a verified caller, and eight more M365 identity actions are available through AI with approval.',
      'Getting around is faster: the header switcher goes Customer › Page with live counts, and organization, site, device and ticket names link everywhere. A Recent list sits in the sidebar and on the dashboard, and a new Attention column on the devices list shows open alerts and tickets.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.123.0',
    date: '2026-10-17',
    title: 'Agents that get past ISP security filters, ticket types, and customer work approval',
    highlights: [
      'With this release’s agent, devices on home networks behind ISP “security” filters such as Comcast xFi Advanced Security and Spectrum Security Shield can connect to hosted Breeze. The agent switches to Encrypted Client Hello only after it detects the filter, and connects as before everywhere else.',
      'Tickets now have a type (Incident, Service Request, Problem or Change), each with its own Service Desk entry, and a Related tickets panel links tickets to each other, such as incidents to the problem behind them.',
      'Optional customer work approval: over-budget or after-hours time is held until the customer approves it in the portal, or you record their decision, and held time is never invoiced. Set a budget on the ticket and turn approval on in the time capture settings.',
      'The remote viewer adds a keyboard mode (Type what I see, or Physical keys with this release’s agent) with IME and dead-key typing, plus view-only, block local input, screenshots, Fit or 100% scaling and a connection stats overlay.',
      'Dynamic groups now update when a device’s tags or custom fields change, and the group rule builder offers custom fields.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.122.0',
    date: '2026-10-11',
    title: 'Larger remote clipboard transfers, AI that researches fixes, and a clearer network map',
    highlights: [
      'With this release’s agent, the remote desktop clipboard handles large text, and a status chip shows which directions policy allows. Each session writes one audit entry for its clipboard activity.',
      'AI suggested fixes can research a problem, propose fixes for you to review and remember the fixes that worked, so later triage checks them first.',
      'The AI assistant can ask to read files in chosen folders on one device, read-only and only after an administrator approves. Passwords, keys and other credentials are never shared.',
      'The network topology page opens on summary cards and role sections, and each device page shows who is already connected to it remotely.',
      'Groundwork for customer-portal hardware and performance views: per-client toggles open read-only portal APIs for hardware health, hardware inventory and performance metrics. Portal pages come in a later release.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.121.0',
    date: '2026-10-02',
    title: 'Pick your AI model, bring your own endpoint, and bill clients for AI usage',
    highlights: [
      'Settings ▸ AI Providers & Models is the one place to manage AI connections, which models are offered and the default for each feature. Organizations can tighten those defaults, and AI Usage breaks spend down by model, feature, technician and organization.',
      'Choose the model for each AI chat from the composer, and switch mid-conversation. Agent policies pick their model the same way.',
      'Connect your own OpenAI-compatible endpoint (vLLM, LiteLLM, OpenRouter and others), verify its models, and use them across AI features, tools included. When a model is unavailable, AI can fail over to your ordered backup list.',
      'Bill clients for AI usage: billing profiles carry AI coverage, markup and per-model prices, usage closes monthly into invoice lines, and a new AI usage by client report shows the totals.',
      'Windows Quick Support now starts for standard (non-admin) users and shows the user an indicator while a technician is viewing.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.120.0',
    date: '2026-10-01',
    title: 'Storage-session backups, integrity-checked restores, and clearer remote consent',
    highlights: [
      'Backups to S3 storage are now written only through short-lived storage sessions (needs agent 0.119.0 or later and HTTPS storage). A card on the Backup policy lists the storage keys used before the upgrade until you replace and disable them.',
      'Restores are checked against each snapshot’s integrity record, and restore results clearly show unattested snapshots, restricted Windows permissions and files-only recoveries.',
      'Remote desktop consent prompts now report whether they were shown and answered, and the technician sees why a session was refused. Update Breeze Assist along with the agent.',
      'AI chat now defaults to Claude Sonnet 5.5, each chat turn is billed for its own usage, and platform admins get a new AI models page.',
      'Built-in patch alert rules can be switched off, and the device Patches tab shows update-ring approvals.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.119.0',
    date: '2026-09-30',
    title: 'Physical network topology, Windows time sync monitoring, and multi-org report series',
    highlights: [
      'Network topology now maps physical links from switch and UniFi evidence, tracks interface health, adds traceroute and impact views, and can explain a problem with an evidence-backed AI investigation.',
      'Windows time sync: each device shows its time source and timezone under Info ▸ Time, a fleet Time page exports CSV evidence, and a Time sync policy tab enforces NTP servers and timezone (needs agent 0.119.0).',
      'Reports: one multi-org report series produces a report for every organization, or the ones you choose. Every run shows its delivery status, and there is a new Backup status report.',
      'Compliance rules in configuration policies now raise an alert on the first failing check and keep it open until the device is compliant again.',
      'Live device inspection (processes, services, event logs, files and registry) now needs the Execute permission on devices, so viewer roles keep inventory but no longer run live reads.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.118.0',
    date: '2026-09-27',
    title: 'Network checks move to Monitors, sturdier backups and restores, and a broad hardening pass',
    highlights: [
      'Network checks are now authored and managed under Monitors, and maintenance windows suppress monitor alerts again.',
      'Backup restores download files through short-lived per-file links, and Hyper-V restores (to a new VM, restore as VM, instant boot) are more reliable and report failures clearly.',
      'Device pages show memory modules per slot, flag stuck agent self-updates and missing Breeze Assist installs, and failed patch installs now show their reason.',
      'Security and reliability hardening across the agent, remote sessions, installers, AI tools and account management — upgrade your agents to 0.118.0.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.117.0',
    date: '2026-09-25',
    title: 'Hardware & RAID health monitoring, business reports, and a System page for your install',
    highlights: [
      'Hardware & RAID health: disks, controllers and RAID arrays (storcli, mdadm, Storage Spaces, ZFS, smartctl and more) report into a new Storage & RAID section on each device, with a device-list column, filter and built-in hardware alerts (needs agent 0.117.0).',
      'Business reports: ready-made templates with options forms and ownership, plus read-only report history for inactive organizations.',
      'Settings ▸ System shows connection status for your integrations and a Deprecations report of anything you still need to move off.',
      'Device anomalies are grouped into episodes: one card per burst instead of one per metric blip, and resolving an episode auto-resolves its alert.',
      'Billing: organizations can override payment terms, and each invoice keeps the theme and page size it was issued with.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.116.0',
    date: '2026-09-23',
    title: 'Accept quotes on a customer\'s behalf, IOC threat scanning, and invoices grouped by ticket',
    highlights: [
      'Record a customer\'s phone or paper acceptance on a quote: "Accept on behalf" issues the invoice straight away, with the method, signer and an optional evidence file on the record — and "Decline on behalf" for the other answer.',
      'Security ▸ IOC Scans: schedule scans from the policy Security tab, review threats across devices, and quarantine or restore them from one page.',
      'Invoice lines can now be grouped by ticket and category on the PDF, the portal and the web invoice, and billable time without an hourly rate is flagged instead of silently inflating hours.',
      'Network topology is now a partner module you switch on from Settings ▸ Partner ▸ Modules, and the customer portal gets a Network overview page.',
      'Disk Cleanup: Windows Update Cleanup no longer hangs under the agent service, and space freed on btrfs hosts is reported correctly (needs agent 0.116.0).',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.115.0',
    date: '2026-09-21',
    title: 'Automatic network topology maps, one alert delivery resolver, and disk cleanup that actually frees space',
    highlights: [
      'Network devices now assemble themselves into a live topology map from passive agent evidence — no active scanning needed — with shared config templates and on-demand diagnostics from the map.',
      'Alerting: one delivery resolver replaces the old "send to everything enabled" fallback, with a real Delivery page (Channels, Routing, Escalation policies) and a preview of who actually gets notified.',
      'Disk Cleanup now deletes for real (space is actually reclaimed), scans any fixed volume, and adds OS-native cleaners — Windows Disk Cleanup/DISM, macOS snapshots/Homebrew, Linux caches/journal.',
      'Billing Profiles replace scattered legacy rate fields with one Rates screen, including minimums and rounding on billed time; existing rates convert automatically on upgrade.',
      'Moving a device to another organization now requires an interactive session, and a step-up MFA prompt when two-factor authentication is on.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.114.0',
    date: '2026-09-17',
    title: 'Four new evidence report types, honest network device polling, and clearer visibility controls',
    highlights: [
      'Four new evidence report types are available under Reports for compliance and QBR evidence: identity & access review, vulnerability management, endpoint management, and threat detection.',
      'The network device page now shows what SNMP polling actually found, including failed polls, instead of hiding them. SNMPv1 devices poll correctly again, and one bad OID instance no longer blanks the whole poll.',
      'The portal Devices page is now a per-organization visibility toggle, off by default, so customers only see it once you turn it on.',
      'The org AI budget editor moved into Org settings, under a new AI tab.',
      "Variables' All Organizations view now lists only partner-wide variables, with each row showing its owning organization.",
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.113.0',
    date: '2026-09-13',
    title: 'Remote desktop sessions that stay up, AI-authored scripts you approve on a card, and service deliverables in the customer portal',
    highlights: [
      'Remote desktop sessions no longer drop after about a minute. Since early August every peer-to-peer session was ended by the server as an orphan; the fix is server-side, so no agent update is needed. Secondary monitors also get correct input and cursor placement on Windows with the updated helper.',
      'The AI assistant can now write a script as a proposal: it is scanned, independently reviewed, and shown to you on an approval card with the goal, risk tier, findings, target devices and the code. Approved runs are verified with an independent device read before the script can be saved to the library, where its origin and reviewer stay visible.',
      'Service deliverables: define deliverable templates, apply them to an organization or contract, track key dates and evidence, and let customers see Service and Documents in the portal. Organizations also get a document library with evidence attachments.',
      'Faster navigation: a Devices & Assets section, recent devices, a jump-back palette and keyboard shortcuts. Consecutive Tier-3 approvals need one step-up ceremony instead of one per decision.',
      'Fixes: AI credit calls reach billing again, the approval mode is kept on the first AI budget save, chat sessions bind to the device you are looking at, UniFi lowercase status values count as online, and decommissioned devices stop being reconciled for peripheral policy.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.112.0',
    date: '2026-09-10',
    title: 'Windows MSI installs again, bound authority for automation, and bare-metal recovery that restores the whole machine',
    highlights: [
      'The Windows agent MSI installs on Windows 10 and 11 again. Since v0.110.0 it refused every fresh install with "requires Windows 10 or Server 2016 or later"; existing agents were never affected.',
      'Some automation now waits for a human after this upgrade: PAM auto-approve rules are suspended until an admin re-approves them, and recurring sensitive-data and network-baseline scans pause until re-saved. QuickBooks, Workspace, connected apps and PAM approval use new dedicated permissions; custom roles need them granted in Settings → Roles.',
      'Remote desktop sessions are capped at 12 hours and end within seconds when a technician loses membership, role, site scope or MFA standing. Devices need the updated agent first.',
      'Bare-metal recovery restores system state (packages, services, firewall, crontabs, /etc) with checksum verification, file backups keep symlinks and ownership, and each system-image snapshot shows whether it is bare-metal restorable.',
      'Lenovo warranty lookup works, approval headlines name the device, and on mobile you can acknowledge or dismiss findings, set a requester contact on new tickets, and land in the note composer when you stop a timer.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.111.0',
    date: '2026-09-09',
    title: 'Work that queues for offline devices, a customer record page, and Stop for running scripts',
    highlights: [
      'Patch jobs, automation script and command actions, and scan/rollback work aimed at an offline device now wait for it instead of failing. The step reads "Queued \u2014 device offline" and the agent claims it on its next heartbeat, so a nightly run across sleeping laptops no longer shows a wall of red. Each automation action has a new "If the device is offline" control (Queue or Skip).',
      'Stop a running script or automation from the UI \u2014 a Stop button on execution history and run detail, a Force stop option, and an honest status when the stop lands too late to take effect.',
      'Every customer now has an organization record page: contacts, sites, devices, tickets, contracts and billing, and activity in one place \u2014 plus a Service Desk section you can switch on or off for your whole partner account.',
      'Devices without an agent are first class. Add a manual asset by hand for anything you track but cannot install on, monitor a website or URL as a target, and open the new network device page for switches, firewalls, printers and NAS that discovery found.',
      'Configuration policies can inherit from a parent policy, and the AI agent builder is now a four-step guided flow with a capability picker that spells out exactly what each agent may do on its own before you create it.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.110.0',
    date: '2026-09-05',
    title: 'Restart prompts users can postpone, device-set billing, and QuickBooks payments',
    highlights: [
      'End users now get a native restart dialog on Windows, macOS and Linux when a patch needs a reboot, and can postpone it a set number of times within a deadline you choose in the patch policy (off by default). The device page shows the scheduled restart and how many postponements are left.',
      'Contracts can bill by device role or device group, with included quantities and overage. Every generated invoice records exactly which devices it billed, and an optional "Billed devices" appendix can print on the PDF. Quotes price by device set too.',
      'QuickBooks Online: push issued invoices, and payments recorded in QuickBooks flow back onto the Breeze invoice automatically.',
      'The customer portal grew Security, Backups, Devices, Tickets with SLA badges, and Reports pages, each behind a per-organization visibility toggle you control.',
      'Run a script again from its history, run scripts as the logged-in user, write device custom fields from script output, set AI budget alert thresholds, and see AI agent impact and graduation evidence before widening an agent\'s autonomy.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.109.0',
    date: '2026-09-01',
    title: 'MFA everywhere, AI ticket triage, and ticketing on mobile',
    highlights: [
      'Multi-factor sign-in is complete: enrol an authenticator, SMS or passkey, and your recovery codes are shown once at enrolment — a mistyped code now tells you instead of silently discarding the setup.',
      'AI agents can now triage tickets: draft a reply you send as yourself, discard, or resolve with a prefilled note — plus weekly org narratives and scheduled sweeps, all off by default.',
      'Tickets on mobile: comment attachments, a running timer with a weekly timesheet, push categories, and auto-suggested time entries from remote sessions.',
      'Organizations can be archived (read-only, with restore) or merged; installer keys default to 30 days and 50 devices.',
      'Remote desktop: Paste Text arrives exactly as typed on any keyboard layout, the macOS helper reconnects after sleep instead of exiting, and the Terminal tab connects first time.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
  {
    version: '0.105.0',
    date: '2026-08-12',
    title: 'Faster fleet views and clearer device health',
    highlights: [
      'Fleet lists load noticeably faster on large tenants.',
      'Device health cards surface reliability at a glance.',
    ],
    learnMoreUrl: 'https://breezermm.com/release-notes',
  },
];
