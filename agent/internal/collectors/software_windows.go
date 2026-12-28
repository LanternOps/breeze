//go:build windows

package collectors

import (
	"errors"
	"log/slog"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"golang.org/x/sys/windows/registry"

	"github.com/breeze-rmm/agent/internal/config"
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
	// The account the agent runs as (SYSTEM for the service). Other users: software_users.go.
	{SoftwareSourceWindowsHKCU, registry.CURRENT_USER, `SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall`, true},
}

var softwareRegistryCollect = collectFromRegistry

const (
	uninstallKeyPath   = `SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall`
	profileListKeyPath = `SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList`
)

var userSoftwareCollect = func() ([]SoftwareItem, error) {
	return userSoftwareSource{
		scope:         SoftwareScopeUser,
		loadedHives:   loadedUserHives,
		readHive:      readUserHive,
		profileExists: userProfileExists,
		cachePath:     filepath.Join(config.GetDataDir(), "user_software.json"),
	}.collect()
}

func loadedUserHives() ([]string, error) {
	key, err := registry.OpenKey(registry.USERS, "", registry.ENUMERATE_SUB_KEYS)
	if err != nil {
		return nil, err
	}
	defer func() { _ = key.Close() }()
	return key.ReadSubKeyNames(-1)
}

func registryKeyExists(root registry.Key, path string) (bool, error) {
	key, err := registry.OpenKey(root, path, registry.QUERY_VALUE)
	if errors.Is(err, registry.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	_ = key.Close()
	return true, nil
}

// readUserHive reads one signed-in user's Uninstall key. The hive can be unloaded at any
// moment, which cuts a listing short without an error, so the result only counts if the hive
// is still there afterwards.
func readUserHive(sid string) ([]SoftwareItem, error) {
	items, readErr := collectFromRegistry(registry.USERS, sid+`\`+uninstallKeyPath)
	loaded, err := registryKeyExists(registry.USERS, sid)
	if err != nil {
		return nil, err
	}
	if !loaded {
		return nil, errUserHiveNotLoaded
	}
	if errors.Is(readErr, registry.ErrNotExist) {
		return nil, nil // nothing installed for this user
	}
	return items, readErr
}

func userProfileExists(sid string) (bool, error) {
	return registryKeyExists(registry.LOCAL_MACHINE, profileListKeyPath+`\`+sid)
}

// CollectObservation retrieves installed software and accounts for each applicable registry root.
func (c *SoftwareCollector) CollectObservation() (SoftwareInventoryObservationV2, error) {
	if c.collectObservation != nil {
		return c.collectObservation()
	}
	results := make([]softwareSourceResult, 0, len(softwareRegistryPaths))
	for _, regPath := range softwareRegistryPaths {
		items, err := softwareRegistryCollect(regPath.root, regPath.path)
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
	for _, observed := range []struct {
		source  string
		collect func() ([]SoftwareItem, error)
	}{
		{SoftwareSourceWindowsUsers, userSoftwareCollect},
		{SoftwareSourceWindowsAppx, storeAppCollect},
	} {
		result := softwareSourceResult{Source: observed.source}
		items, err := observed.collect()
		if err != nil {
			slog.Warn("software inventory source failed", "source", result.Source, "error", err.Error())
			result.FailureCode = SoftwareFailureRegistryReadFailed
		} else {
			result.Items = fitUserSoftware(items, results)
		}
		results = append(results, result)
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
