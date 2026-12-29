//go:build windows

package collectors

import (
	"errors"
	"log/slog"
	"regexp"
	"strings"
	"time"

	"golang.org/x/sys/windows/registry"
)

// Registry paths for installed software
var softwareRegistryPaths = []struct {
	source   string
	root     registry.Key
	path     string
	optional bool
}{
	// 64-bit applications
	{SoftwareSourceWindowsHKLM64, registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall`, false},
	// 32-bit applications on 64-bit Windows
	{SoftwareSourceWindowsHKLM32, registry.LOCAL_MACHINE, `SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall`, true},
	// Per-user applications
	{SoftwareSourceWindowsHKCU, registry.CURRENT_USER, `SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall`, true},
}

var softwareRegistryCollect = collectFromRegistry

const sqlServerRegistryPath = `SOFTWARE\Microsoft\Microsoft SQL Server`

var sqlServerInstancesCollect = collectSQLServerInstances

// collectSQLServerInstances lists the SQL Server instances with their patch level.
// No SQL Server is no error. A list that cannot be read is one: without its rows the
// server would take the instances for removed and close their findings. So the whole
// registry source fails, and the server keeps the last complete inventory.
func collectSQLServerInstances() ([]SoftwareItem, error) {
	const access = registry.QUERY_VALUE | registry.WOW64_64KEY
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, sqlServerRegistryPath+`\Instance Names\SQL`, access)
	if errors.Is(err, registry.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = key.Close() }()
	names, err := key.ReadValueNames(-1)
	if err != nil {
		return nil, err
	}
	var items []SoftwareItem
	for _, name := range names {
		id, err := readStringValue(key, name)
		if err != nil {
			slog.Warn("SQL Server instance has no readable id", "instance", name, "error", err.Error())
			id = ""
		}
		patchLevel := ""
		if id != "" {
			if setup, err := registry.OpenKey(registry.LOCAL_MACHINE, sqlServerRegistryPath+`\`+id+`\Setup`, access); err == nil {
				patchLevel, _ = readStringValue(setup, "PatchLevel")
				_ = setup.Close()
			}
		}
		if patchLevel == "" {
			slog.Warn("SQL Server instance shows no patch level", "instance", name)
		}
		if item, ok := sqlServerInstanceItem(name, id, patchLevel); ok {
			items = append(items, item)
		}
	}
	return items, nil
}

// CollectObservation retrieves installed software and accounts for each applicable registry root.
func (c *SoftwareCollector) CollectObservation() (SoftwareInventoryObservationV2, error) {
	if c.collectObservation != nil {
		return c.collectObservation()
	}
	results := make([]softwareSourceResult, 0, len(softwareRegistryPaths))
	for _, regPath := range softwareRegistryPaths {
		items, err := softwareRegistryCollect(regPath.root, regPath.path)
		if err == nil && regPath.source == SoftwareSourceWindowsHKLM64 {
			var instances []SoftwareItem
			instances, err = sqlServerInstancesCollect()
			items = append(instances, items...)
		}
		if err != nil {
			if regPath.optional && errors.Is(err, registry.ErrNotExist) {
				continue
			}
			slog.Warn("software inventory source failed", "source", regPath.source, "error", err.Error())
			results = append(results, softwareSourceResult{Source: regPath.source, FailureCode: SoftwareFailureRegistryReadFailed})
			continue
		}
		results = append(results, softwareSourceResult{Source: regPath.source, Items: items})
	}
	return buildSoftwareObservation(c.collectorVersion, results, c.now, c.newObservationID), nil
}

func collectFromRegistry(rootKey registry.Key, path string) ([]SoftwareItem, error) {
	key, err := registry.OpenKey(rootKey, path, registry.READ)
	if err != nil {
		return nil, err
	}
	defer key.Close()

	subkeys, err := key.ReadSubKeyNames(-1)
	if err != nil {
		return nil, err
	}

	var software []SoftwareItem

	for _, subkeyName := range subkeys {
		subkey, err := registry.OpenKey(key, subkeyName, registry.READ)
		if err != nil {
			continue
		}

		item := readSoftwareFromKey(subkey)
		// Both reads must happen BEFORE the handle is closed. isSystemComponent
		// used to be called on the already-closed `subkey`, where every registry
		// read fails and the function therefore always answered false — so the
		// SystemComponent=1 / "Update for …" filter below has never actually
		// filtered anything, and Windows Update and system-component entries have
		// been reported as ordinary installed software all along (#3592).
		systemComponent := isSystemComponent(subkey, item.Name)
		subkey.Close()

		// Skip items without a display name or system components
		if item.Name == "" {
			continue
		}

		// Skip Windows updates and system components
		if systemComponent {
			continue
		}

		software = append(software, sanitizeSoftwareInventoryItem(item))
	}

	return software, nil
}

func readSoftwareFromKey(key registry.Key) SoftwareItem {
	item := SoftwareItem{}

	item.Name, _ = readStringValue(key, "DisplayName")
	item.Version, _ = readStringValue(key, "DisplayVersion")
	item.Vendor, _ = readStringValue(key, "Publisher")
	rawDate, _ := readStringValue(key, "InstallDate")
	item.InstallDate = parseInstallDate(rawDate)
	item.InstallLocation, _ = readStringValue(key, "InstallLocation")
	item.UninstallString, _ = readStringValue(key, "UninstallString")

	return item
}

func readStringValue(key registry.Key, name string) (string, error) {
	val, _, err := key.GetStringValue(name)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(val), nil
}

// yyyymmddRegex matches dates in YYYYMMDD format (e.g., "20240115")
var yyyymmddRegex = regexp.MustCompile(`^\d{8}$`)

// parseInstallDate normalizes a Windows registry InstallDate value to ISO 8601
// (YYYY-MM-DD). The registry value is typically YYYYMMDD but some installers
// write locale-dependent strings (e.g. French: "jeu. févr. 12 19:40:25 2026").
// Returns "" for unparseable values so the API stores NULL instead of crashing.
func parseInstallDate(dateStr string) string {
	dateStr = strings.TrimSpace(dateStr)
	if dateStr == "" {
		return ""
	}

	// Most common: YYYYMMDD (e.g., "20240115")
	if yyyymmddRegex.MatchString(dateStr) {
		if t, err := time.Parse("20060102", dateStr); err == nil {
			return t.Format("2006-01-02")
		}
	}

	// Already ISO 8601
	if t, err := time.Parse("2006-01-02", dateStr); err == nil {
		return t.Format("2006-01-02")
	}

	// Try common locale-dependent formats written by various installers
	formats := []string{
		time.RFC3339,
		"2006-01-02T15:04:05Z",
		"2006-01-02 15:04:05",
		"01/02/2006",
		"1/2/2006",
		"02/01/2006",
		"Jan 2, 2006",
		"2 Jan 2006",
		"January 2, 2006",
		"Mon Jan 2 15:04:05 2006",
		"Mon. Jan. 2 15:04:05 2006",
	}

	for _, format := range formats {
		if t, err := time.Parse(format, dateStr); err == nil {
			return t.Format("2006-01-02")
		}
	}

	// Unparseable — return empty so the API inserts NULL rather than crashing
	return ""
}

// isSystemComponent reports whether an Uninstall subkey describes a system
// component or a Windows Update rather than user-facing installed software.
// `key` must still be open; `displayName` is passed in because the caller has
// already read it.
func isSystemComponent(key registry.Key, displayName string) bool {
	// Check SystemComponent flag
	val, _, err := key.GetIntegerValue("SystemComponent")
	if err == nil && val == 1 {
		return true
	}

	// Check for Windows Update entries
	name := displayName
	if strings.HasPrefix(name, "Update for") ||
		strings.HasPrefix(name, "Security Update for") ||
		strings.HasPrefix(name, "Hotfix for") {
		return true
	}

	return false
}
