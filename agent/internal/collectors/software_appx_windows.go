//go:build windows

package collectors

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"

	"github.com/breeze-rmm/agent/internal/config"
)

const (
	// The packages registered for one user, below HKEY_USERS\<SID>_Classes.
	userAppxPackagesPath = `Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages`
	// Every package on the device, with its folder. Only administrators can change it.
	deviceAppxPackagesPath = `SOFTWARE\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\PackageRepository\Packages`
)

var storeAppCollect = func() ([]SoftwareItem, error) {
	items, err := userSoftwareSource{
		scope:         SoftwareScopeStore,
		loadedHives:   loadedUserHives,
		readHive:      readUserStoreApps,
		profileExists: userProfileExists,
		cachePath:     filepath.Join(config.GetDataDir(), "user_store_apps.json"),
	}.collect()
	return lowestAppVersions(items), err
}

// readUserStoreApps lists the Store apps of one signed-in user. As with readUserHive, the
// result only counts if the hive is still loaded afterwards.
func readUserStoreApps(sid string) ([]SoftwareItem, error) {
	classes := sid + "_Classes"
	items, readErr := readStoreApps(classes + `\` + userAppxPackagesPath)
	loaded, err := registryKeyExists(registry.USERS, classes)
	if err != nil {
		return nil, err
	}
	if !loaded {
		return nil, errUserHiveNotLoaded
	}
	if errors.Is(readErr, registry.ErrNotExist) {
		return nil, nil // no Store apps for this user, or a Windows without them
	}
	return items, readErr
}

func readStoreApps(path string) ([]SoftwareItem, error) {
	key, err := registry.OpenKey(registry.USERS, path, registry.ENUMERATE_SUB_KEYS)
	if err != nil {
		return nil, err
	}
	defer func() { _ = key.Close() }()
	fullNames, err := key.ReadSubKeyNames(-1)
	if err != nil {
		return nil, err
	}
	windowsDir, err := windows.GetSystemWindowsDirectory()
	if err != nil {
		return nil, err
	}

	var items []SoftwareItem
	for _, fullName := range fullNames {
		name, version, ok := parseAppxFullName(fullName)
		if !ok {
			continue
		}
		framework, err := isAppxFramework(key, fullName)
		if errors.Is(err, registry.ErrNotExist) {
			continue // removed since the listing
		}
		if err != nil {
			return nil, err
		}
		if framework {
			continue
		}
		folder := appxPackageFolder(fullName)
		if len(folder) > len(windowsDir) && strings.EqualFold(folder[:len(windowsDir)+1], windowsDir+`\`) {
			continue // a part of Windows, such as the Start menu
		}
		items = append(items, sanitizeSoftwareInventoryItem(SoftwareItem{
			Name:    name,
			Version: version,
			Vendor:  readAppxPublisher(folder),
		}))
	}
	return items, nil
}

func isAppxFramework(packages registry.Key, fullName string) (bool, error) {
	key, err := registry.OpenKey(packages, fullName, registry.QUERY_VALUE)
	if err != nil {
		return false, err
	}
	defer func() { _ = key.Close() }()
	value, _, err := key.GetIntegerValue("Framework")
	return err == nil && value != 0, nil
}

// appxPackageFolder looks the folder up in the device's own list. The user's hive has it too,
// but the user can change that value and so make the agent, which runs as SYSTEM, open any
// path, for example a network share.
func appxPackageFolder(fullName string) string {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, deviceAppxPackagesPath+`\`+fullName, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer func() { _ = key.Close() }()
	folder, _ := readStringValue(key, "Path")
	return folder
}

func readAppxPublisher(folder string) string {
	if folder == "" {
		return ""
	}
	manifest, err := os.Open(filepath.Join(folder, "AppxManifest.xml"))
	if err != nil {
		return ""
	}
	defer func() { _ = manifest.Close() }()
	return appxPublisher(manifest)
}
