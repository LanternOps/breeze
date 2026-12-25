import { useState } from "react";
import { X, Filter, ChevronDown, ChevronUp, Tag } from "lucide-react";
import type { DeviceStatus, OSType } from "./deviceTypes";
import {
  DEVICE_ROLES,
  getDeviceRoleLabel,
  getDeviceRoleIcon,
  type DeviceRole,
} from "@/lib/deviceRoles";
import { useTranslation } from "react-i18next";
import "../../lib/i18n";

type DeviceFiltersProps = {
  statusFilter: DeviceStatus[];
  osFilter: OSType[];
  roleFilter?: DeviceRole[];
  siteFilter: string | null;
  tagsFilter: string[];
  sites: { id: string; name: string }[];
  availableTags: string[];
  onStatusChange: (statuses: DeviceStatus[]) => void;
  onOsChange: (os: OSType[]) => void;
  onRoleChange?: (roles: DeviceRole[]) => void;
  onSiteChange: (siteId: string | null) => void;
  onTagsChange: (tags: string[]) => void;
  onClearAll: () => void;
  layout?: "sidebar" | "header";
};

const statusOptions: { value: DeviceStatus; label: string; color: string }[] = [
  { value: "online", label: "Online", color: "bg-green-500" },
  { value: "offline", label: "Offline", color: "bg-red-500" },
  { value: "maintenance", label: "Maintenance", color: "bg-yellow-500" },
  { value: "decommissioned", label: "Decommissioned", color: "bg-slate-500" },
  { value: "updating", label: "Updating", color: "bg-blue-500" },
  { value: "pending", label: "Pending", color: "bg-slate-400" },
];

const osOptions: { value: OSType; label: string }[] = [
  { value: "windows", label: "Windows" },
  { value: "macos", label: "macOS" },
  { value: "linux", label: "Linux" },
];

/** Built while rendering: the labels follow the language of the person. */
const roleOptionList = (): { value: DeviceRole; label: string }[] =>
  DEVICE_ROLES.map((role) => ({ value: role, label: getDeviceRoleLabel(role) }));

export default function DeviceFilters({
  statusFilter,
  osFilter,
  roleFilter = [],
  siteFilter,
  tagsFilter,
  sites,
  availableTags,
  onStatusChange,
  onOsChange,
  onRoleChange,
  onSiteChange,
  onTagsChange,
  onClearAll,
  layout = "sidebar",
}: DeviceFiltersProps) {
  const { t } = useTranslation("devices");
  const roleOptions = roleOptionList();
  const [expandedSections, setExpandedSections] = useState({
    status: true,
    os: true,
    role: true,
    site: true,
    tags: true,
  });

  const toggleSection = (section: keyof typeof expandedSections) => {
    setExpandedSections((prev) => ({ ...prev, [section]: !prev[section] }));
  };

  const handleStatusToggle = (status: DeviceStatus) => {
    if (statusFilter.includes(status)) {
      onStatusChange(statusFilter.filter((s) => s !== status));
    } else {
      onStatusChange([...statusFilter, status]);
    }
  };

  const handleOsToggle = (os: OSType) => {
    if (osFilter.includes(os)) {
      onOsChange(osFilter.filter((o) => o !== os));
    } else {
      onOsChange([...osFilter, os]);
    }
  };

  const handleRoleToggle = (role: DeviceRole) => {
    if (!onRoleChange) return;
    if (roleFilter.includes(role)) {
      onRoleChange(roleFilter.filter((r) => r !== role));
    } else {
      onRoleChange([...roleFilter, role]);
    }
  };

  const handleTagToggle = (tag: string) => {
    if (tagsFilter.includes(tag)) {
      onTagsChange(tagsFilter.filter((t) => t !== tag));
    } else {
      onTagsChange([...tagsFilter, tag]);
    }
  };

  const hasActiveFilters =
    statusFilter.length > 0 ||
    osFilter.length > 0 ||
    roleFilter.length > 0 ||
    siteFilter !== null ||
    tagsFilter.length > 0;

  if (layout === "header") {
    return (
      <div className="flex flex-wrap items-center gap-3">
        {/* Status Filter Dropdown */}
        <div className="relative">
          <details className="group">
            <summary className="flex cursor-pointer items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm font-medium hover:bg-muted">
              <Filter className="h-4 w-4" />
              {t("deviceFilters.status")}{" "}
              {statusFilter.length > 0 && (
                <span className="flex h-5 w-5 items-center justify-center rounded-full bg-primary text-xs text-primary-foreground">
                  {statusFilter.length}
                </span>
              )}
              <ChevronDown className="h-4 w-4 transition group-open:rotate-180" />
            </summary>
            <div className="absolute left-0 top-full z-10 mt-1 w-48 rounded-md border bg-card p-2 shadow-lg">
              {statusOptions.map((option) => (
                <label
                  key={option.value}
                  className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-muted"
                >
                  <input
                    type="checkbox"
                    checked={statusFilter.includes(option.value)}
                    onChange={() => handleStatusToggle(option.value)}
                    className="h-4 w-4 rounded border-border"
                  />
                  <span className={`h-2 w-2 rounded-full ${option.color}`} />
                  <span className="text-sm">{option.label}</span>
                </label>
              ))}
            </div>
          </details>
        </div>

        {/* OS Filter Dropdown */}
        <div className="relative">
          <details className="group">
            <summary className="flex cursor-pointer items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm font-medium hover:bg-muted">
              {t("deviceFilters.osType")}{" "}
              {osFilter.length > 0 && (
                <span className="flex h-5 w-5 items-center justify-center rounded-full bg-primary text-xs text-primary-foreground">
                  {osFilter.length}
                </span>
              )}
              <ChevronDown className="h-4 w-4 transition group-open:rotate-180" />
            </summary>
            <div className="absolute left-0 top-full z-10 mt-1 w-48 rounded-md border bg-card p-2 shadow-lg">
              {osOptions.map((option) => (
                <label
                  key={option.value}
                  className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-muted"
                >
                  <input
                    type="checkbox"
                    checked={osFilter.includes(option.value)}
                    onChange={() => handleOsToggle(option.value)}
                    className="h-4 w-4 rounded border-border"
                  />
                  <span className="text-sm">{option.label}</span>
                </label>
              ))}
            </div>
          </details>
        </div>

        {/* Device Role Filter Dropdown */}
        {onRoleChange && (
          <div className="relative">
            <details className="group">
              <summary className="flex cursor-pointer items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm font-medium hover:bg-muted">
                {t("deviceFilters.deviceRole")}{" "}
                {roleFilter.length > 0 && (
                  <span className="flex h-5 w-5 items-center justify-center rounded-full bg-primary text-xs text-primary-foreground">
                    {roleFilter.length}
                  </span>
                )}
                <ChevronDown className="h-4 w-4 transition group-open:rotate-180" />
              </summary>
              <div className="absolute left-0 top-full z-10 mt-1 max-h-64 w-48 overflow-y-auto rounded-md border bg-card p-2 shadow-lg">
                {roleOptions.map((option) => {
                  const RoleIcon = getDeviceRoleIcon(option.value);
                  return (
                    <label
                      key={option.value}
                      className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-muted"
                    >
                      <input
                        type="checkbox"
                        checked={roleFilter.includes(option.value)}
                        onChange={() => handleRoleToggle(option.value)}
                        className="h-4 w-4 rounded border-border"
                      />
                      <RoleIcon className="h-3.5 w-3.5 text-muted-foreground" />
                      <span className="text-sm">{option.label}</span>
                    </label>
                  );
                })}
              </div>
            </details>
          </div>
        )}

        {/* Site Filter Dropdown */}
        {sites.length > 0 && (
          <select
            value={siteFilter ?? ""}
            onChange={(e) => onSiteChange(e.target.value || null)}
            className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          >
            <option value="">{t("deviceFilters.allSites")}</option>
            {sites.map((site) => (
              <option key={site.id} value={site.id}>
                {site.name}
              </option>
            ))}
          </select>
        )}

        {/* Tags Filter Dropdown */}
        {availableTags.length > 0 && (
          <div className="relative">
            <details className="group">
              <summary className="flex cursor-pointer items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm font-medium hover:bg-muted">
                <Tag className="h-4 w-4" />
                {t("deviceFilters.tags")}{" "}
                {tagsFilter.length > 0 && (
                  <span className="flex h-5 w-5 items-center justify-center rounded-full bg-primary text-xs text-primary-foreground">
                    {tagsFilter.length}
                  </span>
                )}
                <ChevronDown className="h-4 w-4 transition group-open:rotate-180" />
              </summary>
              <div className="absolute left-0 top-full z-10 mt-1 max-h-64 w-48 overflow-y-auto rounded-md border bg-card p-2 shadow-lg">
                {availableTags.map((tag) => (
                  <label
                    key={tag}
                    className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-muted"
                  >
                    <input
                      type="checkbox"
                      checked={tagsFilter.includes(tag)}
                      onChange={() => handleTagToggle(tag)}
                      className="h-4 w-4 rounded border-border"
                    />
                    <span className="text-sm">{tag}</span>
                  </label>
                ))}
              </div>
            </details>
          </div>
        )}

        {/* Clear All Button */}
        {hasActiveFilters && (
          <button
            type="button"
            onClick={onClearAll}
            className="flex items-center gap-1 rounded-md px-3 py-2 text-sm font-medium text-muted-foreground hover:text-foreground"
          >
            <X className="h-4 w-4" />
            {t("deviceFilters.clearFilters")}{" "}
          </button>
        )}
      </div>
    );
  }

  // Sidebar layout
  return (
    <div className="w-64 rounded-lg border bg-card p-4 shadow-xs">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold">{t("deviceFilters.filters")}</h3>
        {hasActiveFilters && (
          <button
            type="button"
            onClick={onClearAll}
            className="text-xs text-muted-foreground hover:text-foreground"
          >
            {t("deviceFilters.clearAll")}{" "}
          </button>
        )}
      </div>

      {/* Status Section */}
      <div className="mt-4 border-t pt-4">
        <button
          type="button"
          onClick={() => toggleSection("status")}
          className="flex w-full items-center justify-between text-sm font-medium"
        >
          {t("deviceFilters.status")}{" "}
          {expandedSections.status ? (
            <ChevronUp className="h-4 w-4" />
          ) : (
            <ChevronDown className="h-4 w-4" />
          )}
        </button>
        {expandedSections.status && (
          <div className="mt-2 space-y-2">
            {statusOptions.map((option) => (
              <label
                key={option.value}
                className="flex cursor-pointer items-center gap-2"
              >
                <input
                  type="checkbox"
                  checked={statusFilter.includes(option.value)}
                  onChange={() => handleStatusToggle(option.value)}
                  className="h-4 w-4 rounded border-border"
                />
                <span className={`h-2 w-2 rounded-full ${option.color}`} />
                <span className="text-sm">{option.label}</span>
              </label>
            ))}
          </div>
        )}
      </div>

      {/* OS Section */}
      <div className="mt-4 border-t pt-4">
        <button
          type="button"
          onClick={() => toggleSection("os")}
          className="flex w-full items-center justify-between text-sm font-medium"
        >
          {t("deviceFilters.operatingSystem")}{" "}
          {expandedSections.os ? (
            <ChevronUp className="h-4 w-4" />
          ) : (
            <ChevronDown className="h-4 w-4" />
          )}
        </button>
        {expandedSections.os && (
          <div className="mt-2 space-y-2">
            {osOptions.map((option) => (
              <label
                key={option.value}
                className="flex cursor-pointer items-center gap-2"
              >
                <input
                  type="checkbox"
                  checked={osFilter.includes(option.value)}
                  onChange={() => handleOsToggle(option.value)}
                  className="h-4 w-4 rounded border-border"
                />
                <span className="text-sm">{option.label}</span>
              </label>
            ))}
          </div>
        )}
      </div>

      {/* Device Role Section */}
      {onRoleChange && (
        <div className="mt-4 border-t pt-4">
          <button
            type="button"
            onClick={() => toggleSection("role")}
            className="flex w-full items-center justify-between text-sm font-medium"
          >
            {t("deviceFilters.deviceRole")}{" "}
            {expandedSections.role ? (
              <ChevronUp className="h-4 w-4" />
            ) : (
              <ChevronDown className="h-4 w-4" />
            )}
          </button>
          {expandedSections.role && (
            <div className="mt-2 max-h-48 space-y-2 overflow-y-auto">
              {roleOptions.map((option) => {
                const RoleIcon = getDeviceRoleIcon(option.value);
                return (
                  <label
                    key={option.value}
                    className="flex cursor-pointer items-center gap-2"
                  >
                    <input
                      type="checkbox"
                      checked={roleFilter.includes(option.value)}
                      onChange={() => handleRoleToggle(option.value)}
                      className="h-4 w-4 rounded border-border"
                    />
                    <RoleIcon className="h-3.5 w-3.5 text-muted-foreground" />
                    <span className="text-sm">{option.label}</span>
                  </label>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Site Section */}
      {sites.length > 0 && (
        <div className="mt-4 border-t pt-4">
          <button
            type="button"
            onClick={() => toggleSection("site")}
            className="flex w-full items-center justify-between text-sm font-medium"
          >
            {t("deviceFilters.site")}{" "}
            {expandedSections.site ? (
              <ChevronUp className="h-4 w-4" />
            ) : (
              <ChevronDown className="h-4 w-4" />
            )}
          </button>
          {expandedSections.site && (
            <div className="mt-2">
              <select
                value={siteFilter ?? ""}
                onChange={(e) => onSiteChange(e.target.value || null)}
                className="h-9 w-full rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              >
                <option value="">{t("deviceFilters.allSites")}</option>
                {sites.map((site) => (
                  <option key={site.id} value={site.id}>
                    {site.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      )}

      {/* Tags Section */}
      {availableTags.length > 0 && (
        <div className="mt-4 border-t pt-4">
          <button
            type="button"
            onClick={() => toggleSection("tags")}
            className="flex w-full items-center justify-between text-sm font-medium"
          >
            {t("deviceFilters.tags")}{" "}
            {expandedSections.tags ? (
              <ChevronUp className="h-4 w-4" />
            ) : (
              <ChevronDown className="h-4 w-4" />
            )}
          </button>
          {expandedSections.tags && (
            <div className="mt-2 max-h-48 space-y-2 overflow-y-auto">
              {availableTags.map((tag) => (
                <label
                  key={tag}
                  className="flex cursor-pointer items-center gap-2"
                >
                  <input
                    type="checkbox"
                    checked={tagsFilter.includes(tag)}
                    onChange={() => handleTagToggle(tag)}
                    className="h-4 w-4 rounded border-border"
                  />
                  <span className="text-sm">{tag}</span>
                </label>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Active Filters Summary */}
      {hasActiveFilters && (
        <div className="mt-4 border-t pt-4">
          <p className="text-xs text-muted-foreground">
            {t("deviceFilters.activeFilters")}
          </p>
          <div className="mt-2 flex flex-wrap gap-1">
            {statusFilter.map((status) => (
              <span
                key={status}
                className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs"
              >
                {statusOptions.find((o) => o.value === status)?.label}
                <button
                  type="button"
                  onClick={() => handleStatusToggle(status)}
                  className="hover:text-destructive"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
            {osFilter.map((os) => (
              <span
                key={os}
                className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs"
              >
                {osOptions.find((o) => o.value === os)?.label}
                <button
                  type="button"
                  onClick={() => handleOsToggle(os)}
                  className="hover:text-destructive"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
            {roleFilter.map((role) => (
              <span
                key={role}
                className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs"
              >
                {getDeviceRoleLabel(role)}
                <button
                  type="button"
                  onClick={() => handleRoleToggle(role)}
                  className="hover:text-destructive"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
            {siteFilter && (
              <span className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs">
                {sites.find((s) => s.id === siteFilter)?.name}
                <button
                  type="button"
                  onClick={() => onSiteChange(null)}
                  className="hover:text-destructive"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            )}
            {tagsFilter.map((tag) => (
              <span
                key={tag}
                className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs"
              >
                {tag}
                <button
                  type="button"
                  onClick={() => handleTagToggle(tag)}
                  className="hover:text-destructive"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
