import type { ConfigFeatureType } from '@breeze/shared';

/**
 * A copy of what the API says each Breeze default does: the `behavior` texts of
 * `apps/api/src/services/policyBaselineDefaults.ts`. Only the tests use it.
 *
 * The defaults page shows a translation only where the API's text equals the English
 * one of the catalog; any other text is shown as it came, in English in every
 * language. So whoever changes a `behavior` there, if only one character, changes
 * together with it:
 * 1. this copy,
 * 2. `configurationPolicies.breezeDefaultsPage.behaviors` in `locales/en/policies.json`,
 * 3. the same key in the other seven languages.
 */
export const BREEZE_DEFAULTS_TEXTS: Record<ConfigFeatureType, string> = {
  remote_access: "Remote Desktop, VNC, and Remote Tools are ON by default; session limits apply.",
  pam: "UAC elevation capture is OFF by default (opt-in via a policy).",
  hardware_monitoring: "Hardware collection is ON by default: RAID every 10 minutes and disk health every 60 minutes.",
  time_sync: "NTP enforcement and timezone auto-fix are OFF by default; expected timezone follows the site.",
  workload_inventory: "Workload listing is OFF by default: container and VM runtimes are detected, but their workloads are not listed until a policy enables it.",
  patch: "Not enforced — no patch deployments are created from policy.",
  backup: "Not enforced — no backups are scheduled.",
  security: "Not enforced — no security posture is applied.",
  maintenance: "Not enforced — no maintenance windows apply.",
  compliance: "Not enforced — no compliance checks run.",
  automation: "Not enforced — no automations execute.",
  event_log: "Not enforced — no event-log collection tuning applies.",
  software_policy: "Not enforced — no allow/block software rules apply.",
  sensitive_data: "Not enforced — no scan settings apply. Scans run only from the policies on the Sensitive Data page.",
  peripheral_control: "Not enforced — peripherals are unrestricted.",
  warranty: "Not enforced — no warranty alerts apply.",
  helper: "Not enforced — Breeze Assist uses its built-in defaults.",
  onedrive_helper: "Not enforced — no OneDrive helper config applies.",
  vulnerability: "Not enforced — vulnerability correlation does not run for these devices.",
  device_lifecycle: "Not enforced — removed devices are kept until deleted manually.",
  monitors: "Not enforced — no monitors are evaluated for these devices.",
  system_protection: "Not enforced — patch installs still attempt a Windows restore point; scripts and software installs do not.",
  containment: "Not enforced — isolation uses the fixed defaults: 72 h TTL, remote relay on, no extra permits, no dead-man.",
  security_agents: "Not enforced — no third-party security agents are installed from policy.",
  wake_on_lan: "Not enforced — Wake button shows on every offline device; Breeze doesn't check or change WOL settings.",
  oem_updates: "Not enforced — no vendor (Dell, Surface, HP, Lenovo) updates are scheduled for these devices.",
};
