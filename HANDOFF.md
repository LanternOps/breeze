# Second look before version 1.0: alerts, monitoring, scripts, flows, patches, software
## State
Working: /alerts, /alerts/[id], /alerts/monitors (list, new, one), /alerts/delivery, /monitoring, /monitoring/printers, /scripts, /scripts/new, /scripts/[id], /flows (all five), /jobs, /jobs/[id], /peripherals, /endpoint-messages, /remote, /remote/sessions, /remote/tools, /logs

Started from `origin/fix/shared-parts-joined-15` at `edf514efbf`. First version, read in the code only. The findings below have not been through the refuting review yet. The final version replaces this file.

Paths are under `apps/web/src/` unless they start with `apps/`.

## Findings so far (code read on both sides; order is not final)

1. **/remote/tools**: changing the tab ends an open terminal without asking. `components/remote/RemoteToolsPage.tsx:1274`, `components/remote/RemoteTerminal.tsx:867-886`.
2. **Menu and organization record → /alerts**: "12 active alerts" opens a list that also holds acknowledged, resolved and suppressed ones. `apps/api/src/routes/navCounts.ts:27`, `apps/api/src/routes/alerts/alerts.ts:386`, `components/organizations/record/OrgOverviewTab.tsx:404`.
3. **/alerts**: one suppressed alert can be undone, many cannot. `components/alerts/AlertList.tsx:233-252`, `apps/api/src/routes/alerts/schemas.ts:30`.
4. **/alerts/delivery**: deleting a channel does not say which escalation policies use it, and the broken step is not marked. `apps/api/src/services/delivery/routingRuleWrites.ts:218-262`.
5. **/jobs**: a cancelled run says "0 executions stopped" though stops were requested, and a cancelled device is drawn as waiting. `components/automations/AutomationRunHistory.tsx:535`, `components/automations/automationRunData.ts:78`.
6. **/scripts**: deleting a script does not say which jobs and flows use it, and works in three ways. `components/scripts/ScriptsPage.tsx:276`, `components/scripts/ScriptEditPage.tsx:343`.
7. **Switching the organization** keeps tab and filters on ten pages and drops them on /jobs, /peripherals, /remote/sessions, /software and /configuration-policies. `lib/orgSwitch.ts`.
8. **Names**: menu, page heading and browser tab say different things, for example "Software Inventory" opens a page called "Software" and "Software" opens "Software Library".
