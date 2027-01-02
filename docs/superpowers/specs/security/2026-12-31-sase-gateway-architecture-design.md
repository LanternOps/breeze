---
status: approved  # design approved 2026-12-31; no work starts until the gates in section 9 pass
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
- **Hub and spoke, not a mesh.** The 2026-06-20 feasibility study proposed a device mesh with our own coordinator and relays. Small customers need an exit and a few office resources, so a mesh adds NAT traversal and relay work they would not benefit from. That study's patch and file distribution ideas are not decided here, but they assumed the mesh and would need another transport.
- **Linux only.** A Windows connector was considered and dropped. Offices without Linux run the gateway as a virtual machine.

## 3. System overview

```
 Laptop (Breeze agent)              Breeze API ── signs policy, devices, grants
   │  WireGuard, UDP 443                ▲  ▲
   │  or HTTPS on TCP 443               │  │ outbound only
   ▼                                    │  │
 Customer gateway (cloud) ──────────────┘  │
   │        │                              │
   │        └── exit role ──► internet, from the customer's static IP
   │
   └── carries, cannot read ──► Office gateway
                                  └── connector role ──► file server, app server, office PC

 Fleet controller ── builds gateways, moves static IPs, signs which gateway serves which customer
```

- **Gateway:** one program, packaged for Debian stable, with roles switched on per install.
- **Fleet controller:** a separate service that alone holds cloud provider credentials.
- **Agent tunnel:** part of the existing Breeze agent, shown through the existing tray app.

The hosted deployments each run their own controller and gateways, and share nothing. Self-hosters run gateways without a controller (§5).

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
- **Outbound control only.** Each gateway keeps one connection out to Breeze, and cloud gateways keep a second one to the controller. There is no admin login and no inbound management port.
- **Keys stay where they are made.** Each laptop and gateway generates its own WireGuard key pair. Only public keys leave it. A gateway makes a new key each time it is assigned to a customer.
- **Blocks by default:** traffic between two laptops, traffic to anything not listed, outgoing port 25, and laptop access to provider metadata addresses.

### Who may give a gateway orders
Two signatures, with different powers. Gateways and laptops check both.

| Signed by | Covers | Cannot |
|---|---|---|
| **Breeze** | Customer state: device keys, office gateway keys, grants, policy, with a version and an expiry | |
| **Fleet controller** | Assignment: this customer is served by this cloud gateway key at this address, with a number that only goes up | Add a device, change a grant, extend an expiry, or name an office gateway key |

The controller passes customer state along but cannot change it. A gateway refuses state older than the newest version it has seen. Where there is no controller, Breeze signs the assignment too.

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

Follows the pattern of `apps/m365-graph-actions-executor`: a small service with a narrow, authenticated interface, so the API never holds the provider credentials. It owns the record of which customer holds which IP, uses only approved images, caps how many servers it may create or delete per hour, and refuses to delete a gateway that still holds a customer's static IP.

**Provider adapters** offer the same operations: create a server, delete a server, reserve an IP, move an IP, release an IP. Each also declares its limits, such as IPs per server, blocked ports, and how far an IP can move.

| Stage | Hosting | Notes |
|---|---|---|
| 1 | DigitalOcean | One reserved IP per server, movable only within one datacenter |
| 2 | Add Vultr | More cities, several IPs per server, own IP blocks in any location |
| 3 | Own servers with an own IP block, one city at a time | Each customer is a small virtual machine from the same image |
| Any | Manual | Office and self-hosted gateways. No controller, so no automatic replacement or IP moves |

**DigitalOcean specifics.** Traffic leaves from a server's own address unless routing is changed to use the reserved IP. Custom images are also wired differently from standard ones. The gateway must set this up itself, and the controller confirms the visible exit IP from outside after every build and failover.

### Failover
Spare gateways with no customer wait in each datacenter. This must work while the Breeze API is down.

1. The controller sees a gateway fail checks made from outside it.
2. It cuts the old gateway off from the static IP and stops it from serving.
3. It picks a spare, which makes a new key. The controller sends it the newest signed customer state and signs a new assignment.
4. It moves the IP, checks the exit from outside, then publishes the assignment.
5. Laptops and office gateways fetch the assignment from a small public address that does not depend on the Breeze API, check it, and switch.

Target: traffic flows again within 60 seconds **(call; unmeasured)**.

**Creating gateways.** Turning the service on is a separate, explicit step for each customer. Assigning a policy to every customer never creates servers. Turning it on shows what will be created.

## 6. Static IPs

- **One per customer, never shared.** An optional second IP in another location covers the loss of a whole location.
- **Laptops connect to a name, never to an IP,** and remember the last address that worked.
- **Moving to a new IP is supported.** Both IPs work for an overlap period, 30 days by default, while the customer updates anyone who trusts the old one. This needs two gateways for that period on providers with one IP per server. Moving to our own servers uses this once per customer.
- **Leaving is risky, so it is explicit.** A released IP can be given to a stranger while a bank still trusts it. Breeze holds it for 30 days after the service is turned off **(call)** and tells the MSP to remove it from allowlists.
- **The same IP is the way in and the way out.** UDP 443 and TCP 443 on it are reserved for the tunnel, and outgoing connections never use those ports as their source.
- **Mail submission ports.** DigitalOcean blocks 465 and 587 on reserved IPs. Where a provider blocks them, only mail programs may send on those two ports outside the tunnel. The policy page says so, and the MSP can turn it off **(call)**.

## 7. The laptop

**Platforms (call).** Phase 1 supports Windows. macOS follows as its own step before phase 2. Linux laptops come later.

**Two connections, controlled separately.** The internet exit turns off on a trusted office network. Office access stays on everywhere, so names work the same at the desk and another office stays reachable.

**Trusting an office network.** A learned network (`learned_networks`) assigned to a site is only a hint, because a fake hotspot can copy a router's identity. Trust also needs fresh signed proof from a **site witness**: an office gateway, or a fixed always-on device the MSP has marked. Ordinary laptops never count, because two coworkers in one hotel could vouch for each other. The proof is checked again after sleep or any network change. With no witness, protection stays on.

| Situation | What happens |
|---|---|
| Hotel sign-in page | Only the sign-in window and what it needs can get out, for a short time. Then protection turns on by itself |
| UDP blocked | Falls back to HTTPS on TCP 443, slower |
| Our edge is down | Reconnects to the spare. If that fails, normal internet with a clear warning. The MSP can choose to block internet instead |
| The network blocks the tunnel | The user is warned and must choose to continue unprotected, if the policy allows it **(call)** |
| Another VPN is running | Stays off and reports the conflict **(call)** |
| User pauses | Allowed for a set time if the policy permits |
| Device isolated (`agent/internal/isolation`, #4618) | The tunnel is removed and normal DNS is restored before isolation is applied. It cannot reconnect until isolation is released and access is granted again |

These states are enforced by the laptop's firewall, so there is no unprotected gap at startup, on wake or while reconnecting.

**Traffic rules**
- The agent's own traffic to Breeze never uses the tunnel, so a broken tunnel cannot cut off support.
- The exit is IPv4 only at first. IPv6 is blocked while protected, so it cannot leak **(call)**.
- DNS goes through the gateway, which uses the customer's chosen filtering service if there is one.
- On unknown networks, other local devices are blocked. A user can mark a home network to allow printing **(call)**.
- Windows uses WireGuard's kernel driver.

### How long access lasts without Breeze
Signed state carries an absolute expiry that a restart or failover does not extend.

| Access | Lasts without contact **(call)** |
|---|---|
| Internet exit | 72 hours |
| Office access | 24 hours |

The exit needs a limit too, because the static IP may itself be trusted by Microsoft 365. A revocation applies as soon as a gateway receives it, and ends connections already open.

## 8. Office access

- **Only listed resources are reachable.** Each is a name, a target at a site, and ports. Everything else is invisible.
- **Encrypted from laptop to office.** The cloud gateway carries this traffic but cannot read it or pretend to be a laptop. This keeps each laptop's identity intact up to the office.
- **Checked twice.** The cloud gateway checks that a laptop may reach that office at all. The office gateway checks each resource.
- **Grants go to devices or device groups in phase 2.** Device groups can span customers, so a group grant applies only to members in the resource's own organization, using the reviewed membership in `apps/api/src/services/executionGroupMembers.ts`. Leaving the group removes access.
- **Sign-in can be added later.** The grant model has a place for "and this person has signed in" from the start.
- **Health is continuous.** An isolated, removed or unhealthy laptop loses access during a session.
- **No address clashes.** Phase 1 reserves separate address ranges for laptops, resources and site routing, even though only the first is used yet. Laptops reach resources by name, and each name maps to a reserved address.
- **"Own PC only"** is a grant type that pairs a laptop with its user's office PC.

## 9. Gates before building

| Gate | Test | Pass | If it fails |
|---|---|---|---|
| 1. Speed | Full path through a gateway to the internet, both directions, one and several connections, at least 10 minutes, each candidate size | About 900 Mbps with several connections, on a size the owner finds affordable for a five-person customer | Revisit shared gateways, or a provider that allows them |
| 2. Failover | A real laptop recovers over UDP and over TCP 443 with the Breeze API turned off. A recently revoked laptop does not | 60 seconds | Up to 5 minutes: tune and test again. Over 5 minutes: a standby per customer instead of shared spares |
| 3. IP reputation | Real provider IPs against a Microsoft 365 location rule and a list of banks and common sites agreed beforehand | The Microsoft 365 rule works, and at least 9 of 10 sites work normally **(call)** | Try the next provider, then an own IP block |
| 4. Support | The owner judges that there is enough support staff for this to add value and not worry | Owner's decision | Wait |

## 10. Tenancy, security and abuse

**Where data lives (call).** Names are the builder's choice, but `tunnel_sessions`, `tunnel_allowlists` and `agent/internal/tunnel` already exist for VNC and proxy sessions, so use a different prefix.

| Data | Ownership |
|---|---|
| Connection policy | Configuration policy feature, partner-wide first |
| Resources and grants | Organization. A resource is a real thing at one customer's site |
| Customer gateway, its static IPs, laptop public keys | Organization |
| Connection and usage history | Organization it was recorded in. It stays there if the device moves |
| Servers, spares, provider accounts | System only, held by the controller, never visible to tenants |

Every tenant table follows `docs/agents/tenancy-rls.md`. Laptop keys and grants are tied to the device's ownership epoch (`device_ownership_epochs`), so moving a device to another organization ends them. Moving, deleting or restricting also clears the copies held by the controller and gateways.

**Row-level security does not reach the edge.** Automated tests must keep trying to cross from one customer to another, to reach an unlisted resource, and to use a revoked key, against real gateways.

**What a break-in gives an attacker**

| Broken into | Can | Cannot |
|---|---|---|
| Cloud gateway | See and alter that customer's internet traffic as it passes, and send its own from the customer's static IP | Read office traffic, or reach other customers |
| Office gateway | Reach what that machine can reach on the office network | Reach other customers |
| Fleet controller | Disrupt service, or put a false gateway in the path of internet traffic, and send its own from a customer's static IP. Read the cached customer state, or give a new spare an older version that has not expired | Add devices or grants, or read office traffic |
| Breeze API | Grant access inside customers' offices | Use provider credentials directly |

The API row is the most serious. MFA and audit on grant changes protect against a stolen login, not a compromised API. The normal agent can already run commands as root on managed machines, so this adds no new class of risk, but it does add another way in. Office gateways run that agent too, so they carry the same risk.

An office gateway must not be isolated like an ordinary device. Linux isolation drops all forwarded traffic, which would cut off the whole office. It gets its own containment action: stop serving and revoke its keys.

**Abuse.** Partners on probation or restricted cannot turn this on, and restricting a partner stops it. In hosted mode this check must be enforced for this feature, because the general partner trust gate defaults to only recording what it would have blocked. Past the monthly allowance, the MSP is told and speed is reduced. Service is never cut off or billed extra without agreement **(call)**. Breeze records which laptop connected, when, and how much data it moved, but not which sites it visited. For an abuse investigation, the MSP can turn on time-limited connection logging, and that is audited **(call)**.

## 11. Phases

| Phase | Delivers |
|---|---|
| 0 | The gates in §9 |
| 1. Internet protection | Hosted only. Cloud gateway with exit role, controller with DigitalOcean, failover, static IP, Windows laptop tunnel, marked always-on devices as site witnesses, policy, tray status. Then macOS |
| 2. Office access | Office gateway with connector and exit roles, resources, grants, install images. The one-command install also opens this to self-hosters |
| 3. Whole office and filtering | Site router role, DNS and web filtering built on the existing DNS integrations |
| Later | Sign-in per resource, phones, nearest exit, inspection through a partner or our own |

Each phase gets its own spec and plan. Hosting stages 2 and 3 in §5 move separately, driven by demand for a city.

## 12. Left to the builder

- How the tunnel is wrapped for TCP 443. WireGuard has no TCP mode, so this must look like ordinary HTTPS, authenticate the gateway, and work for a spare while the Breeze API is down.
- Table, route and package names, and the wire format of signed state and assignments.
- How the image is built, and how health checks are made.
- How many spares each location keeps.
- Tray and console layout, following `apps/web/DESIGN.md` and `docs/agents/ui-coherence.md`.
