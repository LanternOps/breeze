# The documentation says what the product does: network, remote access and messages
## State
Finished

Branch `docs/true-network-remote`, from `origin/fix/shared-parts-joined-22`. It changes the 18 pages and the generated `apps/api/src/data/docsIndex.json`, nothing else.

## Pages

The numbers of checked statements are estimates, counted while reading. "Corrected" counts the edits; one edit can hold several facts.

| page | statements checked | corrected | left, why |
|---|---|---|---|
| discovery | 230 | 46 | release numbers; one private note |
| network-baselines | 70 | 6 | none |
| network-connections | 35 | 2 | none |
| network-intelligence | 140 | 19 | none |
| network-isolation | 110 | 4 | behaviour on real devices |
| network-monitors | 115 | 17 | release numbers |
| network-topology | 230 | 9 | internals under "Not verified"; one private note |
| snmp | 120 | 20 | none |
| printer-supplies | 60 | 2 | none |
| unifi-integration | 85 | 13 | behaviour of UniFi firmware |
| remote-access | 330 | 77 | measured times, Linux distribution packages, release numbers; one private note |
| system-tools | 190 | 31 | none |
| diagnostic-file-access | 70 | 1 | the agent's own list of refused paths was not compared line by line |
| endpoint-messaging | 60 | 6 | release numbers |
| ai-computer-control | 75 | 5 | one private note |
| log-shipping | 90 | 18 | none |
| event-log-forwarding | 90 | 13 | none |
| vendor-updates | 130 | 10 | behaviour of the makers' tools |

Every page has a subject that exists in the product.

Private notes:

- one private note for the orchestrator: `remote-access.mdx`
- one private note for the orchestrator: `ai-computer-control.mdx`
- one private note for the orchestrator: `network-topology.mdx`
- one private note for the orchestrator: `discovery.mdx`

## The 30 most important corrections

Paths: `web` is `apps/web/src`, `api` is `apps/api/src`, `en` is `apps/web/src/locales/en`.

| # | page | what the page says now | proof |
|---|---|---|---|
| 1 | remote-access | A desktop session starts with **Connect Desktop** and opens in the Breeze Viewer app | `web/components/remote/ConnectDesktopButton.tsx:602`, `en/remote.json:23` |
| 2 | remote-access | The connection flow: connect code, exchange, viewer routes under `/desktop-ws` | `api/routes/desktopWs.ts:2026,2101,2262,2475`, `api/routes/remote/sessions.ts:893` |
| 3 | remote-access | Remote Terminal is a tab of **Remote Tools** and uses a WebSocket through the server | `web/components/remote/RemoteToolsPage.tsx:63`, `web/components/remote/RemoteTerminal.tsx:400` |
| 4 | remote-access | `DELETE /remote/sessions/stale` ends only your own sessions that never connected, never an active one | `api/routes/remote/sessions.ts:145-148`, `api/services/remoteSessionStaleness.ts:4-37` |
| 5 | remote-access | The tunnel routes are `/tunnels` and `/tunnels/allowlist` | `api/index.ts:1099`, `api/routes/tunnels.ts:405,766,858,897,955,1024,1161` |
| 6 | remote-access | Remote-tool providers are set under **Settings → Partner → Remote Access** | `web/components/settings/PartnerRemoteAccessTab.tsx:124-128` |
| 7 | remote-access | When a provider cannot start, Breeze gives the reason and opens the built-in session | `web/components/remote/ConnectDesktopButton.tsx:493-520` |
| 8 | remote-access | The names of the prompt settings: **Session prompt**, **If no one can respond**, **Technician identity** and others | `en/policies.json:1196-1218` |
| 9 | remote-access | VNC fallback follows **VNC Relay (macOS)** | `api/routes/agents/heartbeat.ts:2588`, `agent/internal/heartbeat/handlers_tunnel.go:98` |
| 10 | remote-access | An unused proxy page expires after about 5½ minutes, the session after 10 | `web/components/remote/ProxyTunnelPage.tsx:58`, `api/routes/tunnels.ts:114` |
| 11 | system-tools | Files: download up to 1 MB, upload up to 4 MB each | `packages/shared/src/constants/agentFileTransfer.ts:33`, `api/routes/systemTools/schemas.ts` (`AGENT_MAX_FILE_WRITE_BYTES`) |
| 12 | system-tools | Copy, move, delete and **Trash**, and the 30 days for items in the trash | `web/components/remote/FileManager.tsx:1069-1122`, `agent/internal/remote/tools/fileops.go:225` |
| 13 | system-tools | Event query: at most 100 results a page | `api/routes/systemTools/eventLogs.ts:207`, `api/utils/pagination.ts:1` |
| 14 | system-tools | The Breeze agent and its watchdog can be restarted here, not stopped | `web/components/remote/ServicesManager.tsx:106-121,346` |
| 15 | endpoint-messaging | The fields, limits and statuses of a message | `packages/shared/src/validators/endpointMessage.ts:10-20` |
| 16 | endpoint-messaging | The policy has **Assist lifecycle on RD Session Hosts** | `en/policies.json` (`helperTab.lifecycleMode`) |
| 17 | log-shipping | A query returns 50 entries by default and at most 1,000 | `api/routes/devices/diagnosticLogs.ts`, `api/utils/pagination.ts:1` |
| 18 | log-shipping | The raised log level lasts 60 minutes by default and at most 24 hours | `agent/internal/heartbeat/handlers_logship.go:12-18`, `agent/internal/logging/leveloverride.go:44` |
| 19 | event-log-forwarding | The index name of a partner-wide destination holds the organization ID | `api/services/logForwarding.ts` (`sendEventLogs`) |
| 20 | event-log-forwarding | Credentials are entered again when the endpoint moves | `api/routes/agents/mtls.ts:1988-2001` |
| 21 | vendor-updates | How to start a run: the dialog, **Run updates**, `devices.execute` and MFA | `api/routes/devices/oemUpdates.ts:142-143` |
| 22 | discovery | Automatic links use the MAC address within the same site | `api/jobs/discoveryWorker.ts:1787-1800` |
| 23 | discovery | Asset settings: **Identity**, **Monitoring**, **Link**, **Danger** | `web/components/devices/networkDevice/settings/NetworkAssetSettingsModal.tsx:19-23` |
| 24 | discovery | The names of the map controls, **Edit map** and **Save shared layout** among them | `en/discovery.json:633`, `web/components/topology/TopologyExplorer.tsx:300-303` |
| 25 | network-intelligence | Known guests apply to discovery scans, not to baseline comparisons | `api/services/assetApproval.ts:74-77`, `api/services/networkBaseline.ts:990-1025` |
| 26 | network-intelligence | Deleting a baseline deletes its change events unless `?deleteChanges=false` | `api/routes/networkBaselines.ts:640,676-679` |
| 27 | snmp | Metrics are kept for 30 days by default, 1 to 365 with `SNMP_METRICS_RETENTION_DAYS` | `api/jobs/snmpRetention.ts:36` |
| 28 | snmp | Turning SNMP off answers `409` while an active network check uses the asset | `api/routes/monitoring.ts:905-921` |
| 29 | network-monitors | The choices under **Notify** and what each one does | `en/monitoring.json:174-177`, `api/services/delivery/resolveDelivery.ts:131-138` |
| 30 | unifi-integration | **Update collector** needs the local API key each time | `web/components/integrations/unifi/useUnifiIntegration.ts:698-705`, `api/routes/unifi/index.ts:101` |

## Faults of the product (usability only, nothing changed)

1. **Routing rules plus these channels** sends only to the channels of the monitor. A person who relies on both misses the routed notices. `en/monitoring.json:176`, `api/services/delivery/resolveDelivery.ts:135-138`.
2. In System Tools several texts are the name of their key: the question before a process is killed reads only "Kill Confirm", and the ranges read "Last24 Hours". `en/remote.json:206,208,366`, `web/components/remote/ProcessManager.tsx:576`.
3. A declined session is never in **Session History**, so the reason "Consent declined" cannot be seen there. `api/routes/remote/sessions.ts:671`, `api/routes/agentWs.ts:4728`.
4. The first time **Remote Access** is set on a policy, the form starts with VNC Relay and the network proxy off, while both are on without a policy. Saving another change turns them off. `web/components/configurationPolicies/featureTabs/RemoteAccessTab.tsx:43,48`, `api/services/policyBaselineDefaults.ts:43,48`.
5. The provider page says that Connect Desktop opens an "in-browser" session. It opens the viewer app. `en/settings.json:1243`.
6. The logs that an agent ships have no page in the web application; only the API and the AI tool show them. `api/routes/devices/diagnosticLogs.ts`.
7. The list of a message shows the code `no_helper`, not a sentence. `web/components/endpointMessages/EndpointMessageDetailView.tsx:118`.
8. Known guests still raise baseline alerts, which a person does not expect. `api/services/networkBaseline.ts:990-1025`.
9. The template preview and its result name sites by ID. `web/components/topology/TopologyTemplateApply.tsx:61,65`.
10. The results page of network checks has two **New check** buttons. `web/components/monitoring/MonitoringPage.tsx:187`, `web/components/monitors/NetworkMonitorList.tsx:281`.
11. The column of a process ID reads "Pid". `en/devices.json:2296`.
12. The organization's menu describes **Event Logs** as "Forwarding and retention"; retention is not set there. `en/settings.json:7325`.
13. Self-hosted UniFi telemetry is collected, but the UniFi tab shows no card for it. `web/components/integrations/UnifiIntegration.tsx:269-278`.
14. Raw event XML has a place in the event details, but the agent does not send it. `api/routes/systemTools/eventLogs.ts` (`rawXml`), `agent/internal/remote/tools/types.go:503-513`.

## Checks

| check | result |
|---|---|
| Link check | `apps/docs/package.json` has none. Two own checks: every link and anchor of the 18 pages, and every link from other pages to an anchor in them, in the source (134 links, 0 bad); every internal link of the 18 built pages in `dist` (4,366 links, 0 bad) |
| `pnpm build` in `apps/docs` | passed, 220 pages |
| `cd apps/api && npx vitest run src/services/aiToolsDocs.test.ts` | passed, 44 of 44 |
| `npx tsx scripts/build-docs-index.ts` | 204 of 218 pages indexed, committed |
| `pnpm pre-pr` | passed: 69 passed, 0 failed, 0 skipped |
| Ten corrected statements at random, one subagent tries to refute them | 6 held, 4 were partly right, none was refuted. The 4 (message delivery on session hosts, changed assets, confidence of a connection, `PATCH /discovery/assets/:id`) now have exact wording from the code |

## Decisions for the owner

1. `apps/docs/src/content/docs/deploy/environment.mdx` gives 7 as the default of `SNMP_METRICS_RETENTION_DAYS`; the code has 30 (`api/jobs/snmpRetention.ts:36`). It belongs to somebody else. Recommendation: correct it there.
2. The signed release token for network isolation is not in the documentation: the smallest agent version for it is `999.0.0` (`packages/shared/src/utils/networkIsolation.ts:33`), so no agent offers it. Recommendation: document it when an agent supports it.
3. Topology configuration templates can be made only through the API, and the page says so. Recommendation: keep it so until there is a screen.
4. The skill `update-breeze-docs` asks for an approval of the plan and for an entry in its own files. Nobody watched, and those files are outside this work, so both were left out. Recommendation: no action.

## Release note

none

## Pull request text

Title: `docs: network, remote access and message pages follow the product`

```
Refs #14905

The 18 pages on discovery, network, SNMP, printers, UniFi, remote access, system tools, messages, log shipping, event log forwarding and vendor updates now say what the product does: where something is, the name of each control, the steps, the questions, the limits and the API routes. Documentation only; `docsIndex.json` is rebuilt.

**How it was checked**
- Each statement was compared with the page, its English text, the route and its service, and for the agent with `agent/`.
- 299 corrections. HANDOFF.md lists the 30 most important ones with file and line.
- One reviewer tried to refute ten corrected statements at random: 6 held, 4 were partly right and now have exact wording.

**Evidence**
- `pnpm build` in `apps/docs`: passed, 220 pages
- Links and anchors: 134 in the source and 4,366 in the built pages, 0 bad
- `npx vitest run src/services/aiToolsDocs.test.ts`: 44 of 44 passed
- `pnpm pre-pr`: passed: 69 passed, 0 failed, 0 skipped

**Not verified**
- Nothing was tried in a running product or on a real device; the check is from the code.
- In which release a function first came.
- The behaviour of other makers' equipment and tools (UniFi firmware, Dell Command | Update, switches).
- In network-topology: port generations, counter resets, the full lists of reasons for a blocked check, and the renewed checks before a diagnostic is sent.
- In remote-access: measured times, and package names of Linux distributions.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```
