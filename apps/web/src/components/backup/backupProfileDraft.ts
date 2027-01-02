import { Server, Laptop, Command, Terminal, FilePlus2, HardDrive } from "lucide-react";
import { i18n } from "@/lib/i18n";
import type { HypervBackupMethod } from "@breeze/shared";
import {
  createOsPresets,
  createWholeMachinePresets,
} from "../configurationPolicies/featureTabs/backupTabPresets";

// ── Types ──────────────────────────────────────────────────────────────────────
export type BackupProfile = {
  id: string;
  orgId: string | null;
  partnerId: string | null;
  orgName?: string | null;
  name: string;
  description: string | null;
  selections: Record<string, unknown>;
  isActive: boolean;
  inUseByPolicies: number;
  /** The policies of that number that the person may open. Absent on an older server. */
  policies?: { id: string; name: string }[];
  createdAt: string;
  updatedAt: string;
};

export type DraftSelections = {
  file: { enabled: boolean; paths: string[]; excludes: string[] };
  system_image: {
    enabled: boolean;
    includeSystemState: boolean;
    // #5493: wholeMachine makes this ONE system_image selection that also
    // walks the device's OS root (server picks the root from osType), so
    // the resulting snapshot carries files + layout.json + system state
    // together instead of fanning out into a files-only file snapshot and
    // a files-less system_image snapshot.
    wholeMachine: boolean;
    excludes: string[];
  };
  mssql: { enabled: boolean; backupType: string; excludeDatabases: string[] };
  hyperv: {
    enabled: boolean;
    consistencyType: string;
    // #13125: `checkpoint` uploads a production checkpoint's disks in place.
    method: HypervBackupMethod;
    // Stored by the API but not editable here: carried through load → save
    // untouched so saving a profile never drops it. The UI never sets it.
    crashConsistentFallback?: true;
    excludeVms: string[];
  };
};

export type Draft = {
  name: string;
  description: string;
  ownerScope: "organization" | "partner";
  isActive: boolean;
  selections: DraftSelections;
};

export const emptySelections = (): DraftSelections => ({
  file: { enabled: false, paths: [], excludes: [] },
  system_image: { enabled: false, includeSystemState: true, wholeMachine: false, excludes: [] },
  mssql: { enabled: false, backupType: "full", excludeDatabases: [] },
  hyperv: { enabled: false, consistencyType: "application", method: "export", excludeVms: [] },
});

export function inflateSelections(stored: Record<string, unknown> | null | undefined): DraftSelections {
  const base = emptySelections();
  if (!stored || typeof stored !== "object") return base;
  const s = stored as Record<string, Record<string, unknown> | undefined>;
  if (s.file) {
    base.file = {
      enabled: s.file.enabled === true,
      paths: Array.isArray(s.file.paths) ? (s.file.paths as string[]) : [],
      excludes: Array.isArray(s.file.excludes) ? (s.file.excludes as string[]) : [],
    };
  }
  if (s.system_image) {
    base.system_image = {
      enabled: s.system_image.enabled === true,
      includeSystemState: s.system_image.includeSystemState !== false,
      wholeMachine: s.system_image.wholeMachine === true,
      excludes: Array.isArray(s.system_image.excludes)
        ? (s.system_image.excludes as string[])
        : [],
    };
  }
  if (s.mssql) {
    base.mssql = {
      enabled: s.mssql.enabled === true,
      backupType: typeof s.mssql.backupType === "string" ? s.mssql.backupType : "full",
      excludeDatabases: Array.isArray(s.mssql.excludeDatabases)
        ? (s.mssql.excludeDatabases as string[])
        : [],
    };
  }
  if (s.hyperv) {
    base.hyperv = {
      enabled: s.hyperv.enabled === true,
      consistencyType:
        typeof s.hyperv.consistencyType === "string" ? s.hyperv.consistencyType : "application",
      method: s.hyperv.method === "checkpoint" ? "checkpoint" : "export",
      ...(s.hyperv.crashConsistentFallback === true ? { crashConsistentFallback: true as const } : {}),
      excludeVms: Array.isArray(s.hyperv.excludeVms) ? (s.hyperv.excludeVms as string[]) : [],
    };
  }
  return base;
}

/** Enabled-source chip labels for a selections object (list rows + policy picker). */
export function selectionChips(selections: Record<string, unknown> | null | undefined): string[] {
  const s = (selections ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const chips: string[] = [];
  if (s.file?.enabled === true) chips.push(i18n.t("backup:profiles.sourceFile"));
  if (s.system_image?.enabled === true) {
    // #5493: a wholeMachine selection already implies "system state" (it's
    // part of the same snapshot), so show the more descriptive single chip
    // instead of both.
    chips.push(
      s.system_image.wholeMachine === true
        ? i18n.t("backup:profiles.sourceWholeMachine")
        : i18n.t("backup:profiles.sourceSystemState")
    );
  }
  if (s.mssql?.enabled === true) chips.push(i18n.t("backup:profiles.sourceSql"));
  if (s.hyperv?.enabled === true) chips.push(i18n.t("backup:profiles.sourceHyperv"));
  return chips;
}

// ── Creation templates (the #2415 OS presets, promoted) ───────────────────────
export type Template = {
  id: string;
  icon: typeof Server;
  title: string;
  description: string;
  build: () => DraftSelections;
};

export function createTemplates(): Template[] {
  const presets = createOsPresets();
  const byId = new Map(presets.map((preset) => [preset.id, preset]));
  const windows = byId.get("windows");
  const macos = byId.get("macos");
  const linux = byId.get("linux");
  return [
    ...createWholeMachinePresets().map((preset) => ({
      id: preset.id,
      icon: HardDrive,
      title: preset.title,
      description: preset.summary,
      // #5493: whole-machine is ONE system_image selection that also walks
      // the OS root (wholeMachine:true — the server picks '/' or 'C:\' from
      // the device's osType), producing a single snapshot with files +
      // layout.json + system state. Previously this built a SEPARATE file
      // selection alongside system_image, fanning out into two jobs and two
      // incomplete snapshots (#5493).
      build: (): DraftSelections => ({
        ...emptySelections(),
        file: { enabled: false, paths: [], excludes: [] },
        system_image: {
          enabled: true,
          includeSystemState: true,
          wholeMachine: true,
          excludes: [...preset.excludes],
        },
      }),
    })),
    {
      id: "server",
      icon: Server,
      title: i18n.t("backup:profiles.tmplServerTitle"),
      description: i18n.t("backup:profiles.tmplServerDesc"),
      build: () => ({
        ...emptySelections(),
        file: {
          enabled: true,
          paths: [...(windows?.paths ?? [])],
          excludes: [...(windows?.excludes ?? [])],
        },
        system_image: { enabled: true, includeSystemState: true, wholeMachine: false, excludes: [] },
        mssql: { enabled: true, backupType: "full", excludeDatabases: ["tempdb"] },
      }),
    },
    {
      id: "windows-workstation",
      icon: Laptop,
      title: i18n.t("backup:profiles.tmplWindowsWsTitle"),
      description: i18n.t("backup:profiles.tmplWindowsWsDesc"),
      build: () => ({
        ...emptySelections(),
        file: {
          enabled: true,
          paths: [...(windows?.paths ?? [])],
          excludes: [...(windows?.excludes ?? [])],
        },
      }),
    },
    {
      id: "macos-workstation",
      icon: Command,
      title: i18n.t("backup:profiles.tmplMacosWsTitle"),
      description: i18n.t("backup:profiles.tmplMacosWsDesc"),
      build: () => ({
        ...emptySelections(),
        file: {
          enabled: true,
          paths: [...(macos?.paths ?? [])],
          excludes: [...(macos?.excludes ?? [])],
        },
      }),
    },
    {
      id: "linux-server",
      icon: Terminal,
      title: i18n.t("backup:profiles.tmplLinuxServerTitle"),
      description: i18n.t("backup:profiles.tmplLinuxServerDesc"),
      build: () => ({
        ...emptySelections(),
        file: {
          enabled: true,
          paths: [...(linux?.paths ?? [])],
          excludes: [...(linux?.excludes ?? [])],
        },
      }),
    },
    {
      id: "blank",
      icon: FilePlus2,
      title: i18n.t("backup:profiles.tmplBlankTitle"),
      description: i18n.t("backup:profiles.tmplBlankDesc"),
      build: emptySelections,
    },
  ];
}

export function buildSelectionsPayload(selections: DraftSelections): Record<string, unknown> {
  return {
    file: {
      enabled: selections.file.enabled,
      paths: selections.file.paths,
      excludes: selections.file.excludes,
    },
    system_image: {
      enabled: selections.system_image.enabled,
      includeSystemState: selections.system_image.includeSystemState,
      wholeMachine: selections.system_image.wholeMachine,
      excludes: selections.system_image.excludes,
    },
    mssql: {
      enabled: selections.mssql.enabled,
      backupType: selections.mssql.backupType,
      excludeDatabases: selections.mssql.excludeDatabases,
    },
    hyperv: {
      enabled: selections.hyperv.enabled,
      consistencyType: selections.hyperv.consistencyType,
      // Export is the server default: leave it off the wire so a profile that
      // never had a method is saved exactly as before.
      ...(selections.hyperv.method === "checkpoint" ? { method: "checkpoint" } : {}),
      ...(selections.hyperv.crashConsistentFallback === true
        ? { crashConsistentFallback: true }
        : {}),
      excludeVms: selections.hyperv.excludeVms,
    },
  };
}
