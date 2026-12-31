---
status: draft
issue: LanternOps/breeze#3869
supersedes_for_ztna: docs/superpowers/specs/remote-desktop/2026-06-20-unified-mesh-fabric-feasibility.md
related: [4618, 5905, 12369]
---

# Breeze secure access: gateway architecture for VPN, ZTNA and SASE

Architecture design, written 2026-12-31 to be planned from in 2027. **No work starts until the gates in §9 pass.** Prices, provider limits and library choices were read on 2026-12-31 and must be rechecked. Items marked **(call)** were settled by the author of this document and not individually confirmed by the owner.

## 1. Intent

Small customers are expected to have a VPN, mostly so staff can travel, but the products on the market cost far too much for five people. Breeze already runs on the laptops, knows whether they are healthy, and knows which customer they belong to. It can offer the same protection as an included-feeling extra.

This is added value for a later stage of growth. It must not become a service that needs constant attention.

**Goals**
- Protect a traveling laptop on untrusted Wi-Fi with nothing for the user to remember.
- Give each customer a static IP that only they use, so a bank or Microsoft 365 can trust it.
- Let laptops reach chosen office resources without opening a port at the office.
- Let any customer burst to 1 Gbps, whatever their size.
- Run the same gateway in a public cloud, on our own hardware, in an office, or on a self-hoster's server.
- Leave a clear path to whole-office routing and web filtering.

**Not now**
- Phones and tablets.
- TLS inspection, cloud app control (CASB) and data loss prevention.
- A gateway on Windows or macOS, in any role.
- Direct laptop-to-laptop or laptop-to-office connections that skip the gateway.
- Choosing the nearest exit while traveling. Traffic always leaves from the customer's home location.

**It has failed, even if it works, when**
- a customer needs hand-tuning, or anyone logs in to a gateway to change it;
- one customer can reach another customer's network;
- an edge failure stops people working with no warning or way out;
- small customers are asked to pay a separate gateway fee.

## 2. Approaches considered

| Approach | Trade-off | Outcome |
|---|---|---|
| **A. Breeze runs its own gateways** | Most control and a dedicated IP per customer; we carry patching, failover and abuse | **Chosen** |
| B. Rent exits from a VPN provider, keep our own client | Least upkeep, but no provider was found that confirms a dedicated IP per customer | Rejected on the static IP requirement |
| C. Manage Cloudflare's client from Breeze | Lowest upkeep, but dedicated exit IPs are an add-on to Enterprise plans | Rejected on the static IP requirement |

Choices inside A:
- **One gateway per customer, not shared gateways.** Costs slightly more and means more servers. In return, customers are separated by the virtual machine, an outage affects one customer, and sizing is per customer.
- **Hub and spoke, not a mesh.** The 2026-06-20 feasibility study proposed a device mesh with our own coordinator and relays. Small customers need an exit and a few office resources, so a mesh adds NAT traversal and relay work they would not benefit from. That study's patch and file distribution ideas are unaffected.
- **Linux only.** A Windows connector was considered and dropped. Offices without Linux run the gateway as a virtual machine.

## 3. System overview

```
 Laptop (Breeze agent)                 Breeze API ── policy, devices, grants
   │  WireGuard, UDP 443                   ▲   ▲
   │  or TCP 443 fallback                  │   │ outbound only
   ▼                                       │   │
 Customer gateway (cloud) ─────────────────┘   │
   │        │                                  │
   │        └── exit role ──► internet, from the customer's static IP
   │
   └── WireGuard ◄── Office gateway ───────────┘
                       └── connector role ──► file server, app server, office PC

 Fleet controller ── builds and replaces cloud gateways, moves static IPs
```

- **Gateway:** one program, packaged for Debian stable, with roles switched on per install.
- **Fleet controller:** a separate service that alone holds cloud provider credentials.
- **Agent tunnel:** part of the existing Breeze agent, shown through the existing tray app.

Each Breeze deployment runs its own controller and its own gateways. Nothing is shared between deployments.

## 4. The gateway

### Roles

| Role | Does | Where |
|---|---|---|
| Exit | Sends traffic to the internet from a static IP | Cloud, own hardware, office |
| Connector | Forwards to listed local resources | Office |
| Site router (phase 3) | Carries a whole office's traffic, including devices with no agent | Office |

An office gateway can be an exit using the office's own IP. It needs one reachable port, or a cloud gateway in front of it.

### Rules
- **One customer per gateway, always.** A gateway holds one customer's keys and configuration, wherever it runs.
- **Kernel WireGuard and nftables.** Userspace WireGuard is unlikely to meet the speed goal.
- **Outbound control only.** The gateway keeps one connection out to Breeze, receives its full desired state, applies it, and reports what it applied. It has no admin login and no inbound management port.
- **Keys stay where they are made.** Each laptop and gateway generates its own WireGuard key pair. Only public keys are sent to Breeze.
- **Keeps working without Breeze.** The last applied state survives a restart. See §7 for how long.
- **Blocks by default:** traffic between two laptops, traffic to anything not listed, outgoing port 25, and access to provider metadata addresses.

### Installing it

| Where | How |
|---|---|
| Cloud and own hardware | Prebuilt image, created by the controller |
| Office with a virtual machine host | Hyper-V, VMware or Proxmox image |
| Office without one | Mini PC from a USB installer |
| Any Debian server | One command with a one-time join code |

### Updating it
- **Cloud:** never changed in place. The controller builds a new gateway, moves the customer, then deletes the old one. The operator's own organization goes first.
- **Office:** updates in place, checks that it can still reach Breeze and pass traffic, and goes back to the previous version if not. Office gateways also run the normal Breeze agent for monitoring and operating system patches. Cloud gateways do not.

## 5. The fleet controller

Follows the pattern of `apps/m365-graph-actions-executor`: a small service with a narrow, authenticated interface, so the API never holds the provider credentials.

**Provider adapters** offer the same operations: create a server, delete a server, reserve an IP, move an IP, release an IP. Each also declares its limits, such as IPs per server, blocked ports and regions.

| Stage | Hosting | Notes |
|---|---|---|
| 1 | DigitalOcean | One reserved IP per server, which suits one gateway per customer |
| 2 | Add Vultr | More cities, several IPs per server, own IP blocks in any location |
| 3 | Own servers with an own IP block, one city at a time | Each customer is a small virtual machine from the same image |
| Any | Manual | Office and self-hosted gateways. Breeze cannot replace them or move their IP |

**Failover.** Each location keeps spare gateways with no customer on them. When a gateway fails checks made from outside it, the controller assigns a spare, gives it that customer's state, and moves the static IP. This must work while the Breeze API is down, so the controller keeps its own copy of the state it needs. Laptops are told the public keys of the spares in their location in advance, so they can reconnect without asking Breeze. Target: traffic flows again within 60 seconds **(call; unmeasured)**.

**Limits on the controller.** It caps how many servers it may create or delete per hour, and refuses to delete a gateway that still holds a customer's static IP.

## 6. Static IPs

- **One per customer, never shared or reused while in use.** An optional second IP in another location covers the loss of a whole location.
- **Laptops connect to a name, never to an IP,** and remember the last address that worked.
- **Moving to a new IP is supported.** Both IPs work for an overlap period, 30 days by default, while the customer updates anyone who trusts the old one. Moving to our own servers uses this once per customer.
- **Leaving is risky, so it is explicit.** A released IP can be given to a stranger while a bank still trusts it. Breeze holds it for 30 days after the service is turned off **(call)** and tells the MSP to remove it from allowlists.
- **Mail submission ports.** DigitalOcean blocks 465 and 587 on reserved IPs. Where a provider blocks them, those two ports skip the tunnel, and the policy page says so **(call)**.

## 7. The laptop

**Connects by itself.** The tunnel is on unless the laptop is on a trusted office network. A learned network (`learned_networks`) assigned to a site is only a hint, because a fake hotspot can copy a router's identity. Trust also needs a signed reply from a Breeze device on that network. Without one, the tunnel stays on.

| Situation | What happens |
|---|---|
| Hotel sign-in page | Short pause limited to signing in, then on by itself |
| UDP blocked | Falls back to TCP 443, slower |
| Gateway lost | Reconnects to the spare; if that fails, normal internet with a clear warning. The MSP can choose to block internet instead |
| Another VPN is running | Stays off and reports the conflict **(call)** |
| User pauses | Allowed for a set time if the policy permits |
| Device isolated (#4618) | Tunnel comes down and access is revoked. Isolation rules win |

**Traffic rules**
- The agent's own traffic to Breeze never uses the tunnel, so a broken tunnel cannot cut off support.
- The exit is IPv4 only at first. IPv6 is blocked while protected, so it cannot leak **(call)**.
- DNS goes through the gateway, which uses the customer's chosen filtering service if there is one.
- Windows uses WireGuard's kernel driver.

**When Breeze is unreachable:** internet protection keeps working with no time limit. Office access stops after 24 hours without a renewed grant, because a revoked laptop must not keep it **(call)**.

## 8. Office access

- **Only listed resources are reachable.** Each is a name, a target at a site, and ports. Everything else is invisible.
- **Checked twice.** The customer gateway and the office gateway each enforce the list.
- **Grants go to devices or device groups in phase 2.** The model also holds "and this person has signed in" from the start, so sign-in can be added per resource without a redesign.
- **Health is continuous.** An isolated, removed or unhealthy laptop loses access during a session.
- **No address clashes.** Hotels and offices often use the same private ranges. Laptops reach resources by name, and each name maps to an address from a range reserved for this.
- **"Own PC only"** is a grant type that pairs a laptop with its user's office PC.

## 9. Gates before building

1. **Speed.** On short-lived servers of each candidate size, measure WireGuard in both directions with one and several connections, for at least 10 minutes. The smallest size that holds about 900 Mbps with several connections becomes the minimum size. If only larger sizes pass, revisit one gateway per customer.
2. **Failover.** In the same test, measure how long a static IP takes to move and carry traffic again.
3. **IP reputation.** Use real provider IPs with several banks, a Microsoft 365 location rule, and common websites. Data center IPs are sometimes distrusted.
4. **Support.** There is enough support staff that this adds value and not worry. The owner decides.

## 10. Tenancy, security and abuse

**Where data lives (call).** Names are the builder's choice, but `tunnel_sessions`, `tunnel_allowlists` and `agent/internal/tunnel` already exist for VNC and proxy sessions, so use a different prefix.

| Data | Ownership |
|---|---|
| Connection policy | Configuration policy feature, partner-wide first |
| Resources and grants | Organization. A resource is a real thing at one customer's site |
| Customer gateway, its static IPs, laptop public keys | Organization |
| Servers, spares, provider accounts | System only, held by the controller, never visible to tenants |

Every tenant table follows `docs/agents/tenancy-rls.md`. A device that moves organization loses its key and grants.

**Row-level security does not reach the edge.** Automated tests must keep trying to cross from one customer to another, to reach an unlisted resource, and to use a revoked key, against real gateways.

**What a break-in gives an attacker**

| Broken into | Can | Cannot |
|---|---|---|
| One gateway | See that customer's traffic passing through | Reach other customers, or unlisted office resources |
| A stolen office gateway | Use that customer's keys until cut off | Reach other customers |
| Breeze API | Grant access within customers' networks | Use provider credentials directly |
| Fleet controller | Disrupt or replace gateways | Read tenant data in Breeze |

The API row is the largest risk. Grant changes are audited, need MFA and an interactive session, and alert the MSP.

**Abuse.** Partners on probation or restricted cannot turn this on. Each customer has a monthly allowance and an alert on unusual use. Breeze records which laptop connected, when, and how much data it moved, but not which sites it visited. For an abuse investigation, the MSP can turn on time-limited connection logging, and that is audited **(call)**.

## 11. Phases

| Phase | Delivers |
|---|---|
| 0 | The gates in §9 |
| 1. Internet protection | Cloud gateway with exit role, controller with DigitalOcean, static IP, laptop tunnel, policy, tray status |
| 2. Office access | Office gateway with connector role, resources, grants, install images |
| 3. Whole office and filtering | Site router role, DNS and web filtering built on the existing DNS integrations |
| Later | Sign-in per resource, phones, nearest exit, inspection through a partner or our own |

Each phase gets its own spec and plan. Hosting stages 2 and 3 in §5 move separately, driven by demand for a city.

## 12. Left to the builder

- The TCP 443 fallback, as long as it works on networks that allow only web traffic.
- Table, route and package names, and the wire format of the desired state.
- How the image is built, and how health checks are made.
- How many spares each location keeps.
- Tray and console layout, following `apps/web/DESIGN.md` and `docs/agents/ui-coherence.md`.
