<p align="center">
  <img src="docs/assets/breeze-logo.png" alt="" width="72" />
</p>

<h1 align="center">Breeze</h1>

<p align="center">
  <strong>Open-source RMM and PSA for MSPs and internal IT teams</strong><br />
  Manage Windows, macOS, and Linux devices, resolve tickets, and invoice clients in one console.<br />
  Let Breeze AI investigate alerts and propose fixes for your approval.<br />
  Self-host for free with unlimited devices and technicians.
</p>

<p align="center">
  <a href="https://breezermm.com/videos/dashboard-tour/"><strong>▶ Dashboard tour</strong></a> ·
  <a href="#quick-start"><strong>Self-host</strong></a> ·
  <a href="https://breezermm.com/#cloud-signup">Try Cloud</a> ·
  <a href="https://docs.breezermm.com/">Docs</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/core-AGPL--3.0-blue" alt="Core license AGPL-3.0" /></a>
  <a href="https://github.com/LanternOps/breeze/releases/latest"><img src="https://img.shields.io/github/v/release/LanternOps/breeze" alt="Latest release" /></a>
  <a href="https://breezermm.com/discord/"><img src="https://img.shields.io/badge/Discord-join-5865F2" alt="Join Discord" /></a>
</p>

[![Breeze dashboard showing 94 devices across six organizations, a low disk space alert, open tickets, and patch compliance](docs/assets/breeze-dashboard.webp)](https://breezermm.com/videos/dashboard-tour/)

**The server’s C: drive is 93.5% full. Can it wait until Friday?** Check the [storage forecast](https://docs.breezermm.com/features/disk-space-over-time/) to see how fast the drive is filling. If it can’t wait, ask Breeze AI to [preview a cleanup](https://docs.breezermm.com/features/filesystem-analysis/). Review the files before you approve the change, then log your time on the ticket.

[Watch AI troubleshoot a slow server](https://breezermm.com/videos/ai-troubleshoot/) · [Set up patch rings](https://breezermm.com/videos/patching-setup/) · [Go from quote to invoice](https://breezermm.com/videos/quote-to-cash/)

## Quick start

Breeze Community is free to run on your own infrastructure. You cover hosting and, if you enable AI, model usage. See [licensing](#license) for commercial extensions or [compare hosting options](https://breezermm.com/pricing/).

### Self-host with Docker

Use an x86-64 Linux server with Docker Engine, the Compose plugin, curl, and OpenSSL. The [server requirements](https://docs.breezermm.com/getting-started/prerequisites/) start at 2 CPU cores, 4 GiB RAM, and 20 GiB of free disk space.

Choose a hostname your devices can reach. A dashboard served only on `localhost` won't work for other machines. Run the [guided installer](scripts/guided-setup.sh) in an empty directory.

```bash
mkdir breeze && cd breeze
curl -fsSLO https://raw.githubusercontent.com/LanternOps/breeze/main/scripts/guided-setup.sh
chmod +x guided-setup.sh
./guided-setup.sh
```

Choose the latest release. Setup verifies the signed image inventory, pins the images by digest, generates your configuration, and asks before starting Docker Compose. Sign in with the one-time admin credentials, then confirm in the installer so it removes them from `.env`.

<details>
<summary>Manual start and upgrades</summary>

For a **manual start**, replace the last command above with `./guided-setup.sh --download --no-up`. Review the generated [environment settings](https://docs.breezermm.com/deploy/environment/) and keep the pinned image references. An empty production database requires `BREEZE_BOOTSTRAP_ADMIN_EMAIL` and `BREEZE_BOOTSTRAP_ADMIN_PASSWORD` on first boot. Run `docker compose up -d`, sign in, then remove the bootstrap values from `.env` and recreate the API container.

For an **upgrade**, read the [release notes](https://github.com/LanternOps/breeze/releases) and [upgrade guide](https://docs.breezermm.com/deploy/upgrades/) first. Back up your data and check for Compose file changes. Download the current installer and run `bash guided-setup.sh --upgrade` from your install directory. A plain `docker compose pull` fetches the same pinned images.

</details>

### Enroll your first device

1. In the dashboard, create an organization and a site for your test device.
2. Open **Devices → Add Device** and select the site. Download the installer for Windows or macOS, or use **CLI Commands** for Linux, macOS, or Windows.
3. Run the installer or generated command on the device. Once it appears online in **Devices**, open **Performance** to check CPU, memory, and storage.

[Watch the first-device walkthrough](https://breezermm.com/videos/onboarding/) · [Agent installation and OS support](https://docs.breezermm.com/agents/installation/) · [Troubleshoot setup](https://docs.breezermm.com/getting-started/quickstart/#troubleshooting)

If Breeze helps your team, **star this repository** or [share a script or deployment tip](https://github.com/LanternOps/breeze/discussions/categories/show-and-tell) with other self-hosters.

## Features

Breeze combines remote monitoring and management (RMM) with professional services automation (PSA). Manage each customer as an organization with its own sites, devices, and policies. Already have a service desk? Switch to [RMM only](https://docs.breezermm.com/reference/partner-management/#service-management-mode).

| Task | What you can do |
| --- | --- |
| Monitor your fleet | Track [device inventory](https://docs.breezermm.com/features/devices/), discover network equipment, and [alert](https://docs.breezermm.com/features/monitors/) on a stopped service or a drive projected to fill. |
| Support a user | Open a [remote desktop, terminal, or file browser](https://docs.breezermm.com/features/remote-access/) from the device record. |
| Roll out changes | Test [patches](https://docs.breezermm.com/features/patch-management/) on a pilot ring before a wider rollout. Run scripts across device groups and schedule software installs for the next maintenance window. |
| Protect client data | Schedule [endpoint backups](https://docs.breezermm.com/backup/overview/), track missed jobs, and restore individual files. |
| Run the service desk | Bring alerts, email, and portal requests into [one ticket queue](https://docs.breezermm.com/features/ticketing/). Track SLAs and turn billable time and parts into [invoices](https://docs.breezermm.com/features/invoices/). |

[Explore all features](https://breezermm.com/features/) · [Beta and preview features](https://docs.breezermm.com/deploy/beta-and-preview-features/) · [Latest releases](https://github.com/LanternOps/breeze/releases)

### Breeze AI

> Which devices have failed patches? Group them by customer and show me the oldest failures first.

Ask [Breeze AI](https://docs.breezermm.com/features/breeze-ai/) in the console or connect an external AI client through the [MCP server](https://docs.breezermm.com/features/mcp-server/). Breeze checks permissions and [classifies each action](https://docs.breezermm.com/features/ai/#ai-risk-engine). In chat, AI can read metrics automatically and must ask before running a script.

For recurring work, enable [AI agents](https://docs.breezermm.com/features/ai-agents/) in **Shadow** mode. They investigate alerts and propose actions for review. Approving a proposal runs it.

Self-hosters can [configure Anthropic or an OpenAI-compatible endpoint](https://docs.breezermm.com/features/bring-your-own-llm-key/). Review what data your provider receives before enabling AI. [Wisp](https://docs.breezermm.com/features/wisp/), the personal triage assistant, is available only on paid Breeze Cloud plans.

## Security

Breeze manages devices with elevated privileges. Review the [security practices](docs/security/SECURITY_PRACTICES.md) before deployment. Security fixes ship in the latest release only. Self-hosters should follow [security advisories](https://github.com/LanternOps/breeze/security/advisories) and keep their installations current.

Report vulnerabilities privately to [security@breezermm.com](mailto:security@breezermm.com). See the [disclosure policy](SECURITY.md).

## Contributing

- **Trying Breeze?** [Ask a question](https://github.com/LanternOps/breeze/discussions) or [join Discord](https://breezermm.com/discord/). Tell us which OS you tried and where you got stuck.
- **Found a bug?** [Open a bug report](https://github.com/LanternOps/breeze/issues/new?template=bug_report.yml) with your Breeze version and steps to reproduce it.
- **Want to build something?** Browse [good first issues](https://github.com/LanternOps/breeze/contribute) and read the [contribution guide](CONTRIBUTING.md) for local setup and the development workflow.

### Architecture

The [Go agent](agent/) connects to the [Hono API](apps/api/) over WebSocket or HTTP. The [Astro and React dashboard](apps/web/) uses the same API. PostgreSQL enforces row-level security for tenant data, and BullMQ runs background jobs on Redis. [Explore the architecture](https://docs.breezermm.com/getting-started/architecture/).

### Contributors

Thank you to everyone who has contributed to Breeze.

<!-- contributors:start -->
<a href="https://github.com/ToddHebebrand"><img src="https://avatars.githubusercontent.com/u/8375744?v=4&amp;s=128" width="64" height="64" alt="ToddHebebrand" title="ToddHebebrand (@ToddHebebrand)" /></a>
<a href="https://github.com/bdunncompany"><img src="https://avatars.githubusercontent.com/u/17571793?v=4&amp;s=128" width="64" height="64" alt="bdunncompany" title="bdunncompany (@bdunncompany)" /></a>
<a href="https://github.com/JonathanPitre"><img src="https://avatars.githubusercontent.com/u/15003329?v=4&amp;s=128" width="64" height="64" alt="JonathanPitre" title="JonathanPitre (@JonathanPitre)" /></a>
<a href="https://github.com/fabicarvano"><img src="https://avatars.githubusercontent.com/u/205927015?v=4&amp;s=128" width="64" height="64" alt="fabicarvano" title="fabicarvano (@fabicarvano)" /></a>
<a href="https://github.com/lennonflima"><img src="https://avatars.githubusercontent.com/u/62125964?v=4&amp;s=128" width="64" height="64" alt="lennonflima" title="lennonflima (@lennonflima)" /></a>
<a href="https://github.com/jeffharlan"><img src="https://avatars.githubusercontent.com/u/135848464?v=4&amp;s=128" width="64" height="64" alt="jeffharlan" title="jeffharlan (@jeffharlan)" /></a>
<a href="https://github.com/Bbomby"><img src="https://avatars.githubusercontent.com/u/68076953?v=4&amp;s=128" width="64" height="64" alt="Bbomby" title="Bbomby (@Bbomby)" /></a>
<a href="https://github.com/ramphex"><img src="https://avatars.githubusercontent.com/u/43665314?v=4&amp;s=128" width="64" height="64" alt="ramphex" title="ramphex (@ramphex)" /></a>
<a href="https://github.com/PJF16"><img src="https://avatars.githubusercontent.com/u/1500446?v=4&amp;s=128" width="64" height="64" alt="PJF16" title="PJF16 (@PJF16)" /></a>
<a href="https://github.com/advenimus"><img src="https://avatars.githubusercontent.com/u/102630001?v=4&amp;s=128" width="64" height="64" alt="advenimus" title="advenimus (@advenimus)" /></a>
<a href="https://github.com/jasonhorneco"><img src="https://avatars.githubusercontent.com/u/195944883?v=4&amp;s=128" width="64" height="64" alt="jasonhorneco" title="jasonhorneco (@jasonhorneco)" /></a>
<a href="https://github.com/hcaldicott"><img src="https://avatars.githubusercontent.com/u/1539430?v=4&amp;s=128" width="64" height="64" alt="hcaldicott" title="hcaldicott (@hcaldicott)" /></a>
<a href="https://github.com/jay23606"><img src="https://avatars.githubusercontent.com/u/4602056?v=4&amp;s=128" width="64" height="64" alt="jay23606" title="jay23606 (@jay23606)" /></a>
<a href="https://github.com/mvthul"><img src="https://avatars.githubusercontent.com/u/53946558?v=4&amp;s=128" width="64" height="64" alt="mvthul" title="mvthul (@mvthul)" /></a>
<a href="https://github.com/sr1k3sh"><img src="https://avatars.githubusercontent.com/u/45138040?v=4&amp;s=128" width="64" height="64" alt="sr1k3sh" title="sr1k3sh (@sr1k3sh)" /></a>
<a href="https://github.com/bgatestmg"><img src="https://avatars.githubusercontent.com/u/153768976?v=4&amp;s=128" width="64" height="64" alt="bgatestmg" title="bgatestmg (@bgatestmg)" /></a>
<a href="https://github.com/FRONTRANGEHEALTHIT"><img src="https://avatars.githubusercontent.com/u/271958509?v=4&amp;s=128" width="64" height="64" alt="FRONTRANGEHEALTHIT" title="FRONTRANGEHEALTHIT (@FRONTRANGEHEALTHIT)" /></a>
<a href="https://github.com/MikeFTV"><img src="https://avatars.githubusercontent.com/u/120562221?v=4&amp;s=128" width="64" height="64" alt="MikeFTV" title="MikeFTV (@MikeFTV)" /></a>
<a href="https://github.com/ODC-JR"><img src="https://avatars.githubusercontent.com/u/199662328?v=4&amp;s=128" width="64" height="64" alt="ODC-JR" title="ODC-JR (@ODC-JR)" /></a>
<a href="https://github.com/cehaho"><img src="https://avatars.githubusercontent.com/u/56485277?v=4&amp;s=128" width="64" height="64" alt="cehaho" title="cehaho (@cehaho)" /></a>
<a href="https://github.com/Jay-Starlux"><img src="https://avatars.githubusercontent.com/u/122799880?v=4&amp;s=128" width="64" height="64" alt="Jay-Starlux" title="Jay-Starlux (@Jay-Starlux)" /></a>
<a href="https://github.com/Jerbear420"><img src="https://avatars.githubusercontent.com/u/7896053?v=4&amp;s=128" width="64" height="64" alt="Jerbear420" title="Jerbear420 (@Jerbear420)" /></a>
<a href="https://github.com/aayush-ashok"><img src="https://avatars.githubusercontent.com/u/54711854?v=4&amp;s=128" width="64" height="64" alt="aayush-ashok" title="aayush-ashok (@aayush-ashok)" /></a>
<a href="https://github.com/CookieSource"><img src="https://avatars.githubusercontent.com/u/36531905?v=4&amp;s=128" width="64" height="64" alt="CookieSource" title="CookieSource (@CookieSource)" /></a>
<a href="https://github.com/Beehtrix"><img src="https://avatars.githubusercontent.com/u/26940511?v=4&amp;s=128" width="64" height="64" alt="Beehtrix" title="Beehtrix (@Beehtrix)" /></a>
<a href="https://github.com/obsidiangroup"><img src="https://avatars.githubusercontent.com/u/54423468?v=4&amp;s=128" width="64" height="64" alt="obsidiangroup" title="obsidiangroup (@obsidiangroup)" /></a>
<a href="https://github.com/LewisLosa"><img src="https://avatars.githubusercontent.com/u/95869100?v=4&amp;s=128" width="64" height="64" alt="LewisLosa" title="LewisLosa (@LewisLosa)" /></a>
<a href="https://github.com/JayDawgZA"><img src="https://avatars.githubusercontent.com/u/278054780?v=4&amp;s=128" width="64" height="64" alt="JayDawgZA" title="JayDawgZA (@JayDawgZA)" /></a>
<a href="https://github.com/licahoratiu"><img src="https://avatars.githubusercontent.com/u/30364687?v=4&amp;s=128" width="64" height="64" alt="licahoratiu" title="licahoratiu (@licahoratiu)" /></a>
<a href="https://github.com/travroo321"><img src="https://avatars.githubusercontent.com/u/39356748?v=4&amp;s=128" width="64" height="64" alt="travroo321" title="travroo321 (@travroo321)" /></a>
<!-- contributors:end -->

<details>
<summary>Sponsors</summary>

<!-- sponsors:start -->
_No public sponsors yet. [Become the first sponsor →](https://github.com/sponsors/LanternOps)_
<!-- sponsors:end -->

</details>

## License

The Breeze Community core is licensed under [AGPL-3.0](LICENSE). Extensions in [`ee/`](ee/) are covered by the [Breeze Commercial License](ee/LICENSE) and require a commercial agreement for production use.
