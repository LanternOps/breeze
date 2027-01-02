//go:build windows

package collectors

import (
	"errors"
	"fmt"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows/registry"
)

// stubUserSoftware replaces the read of the other users' hives; no Store apps are found.
func stubUserSoftware(t *testing.T, items []SoftwareItem, err error) {
	t.Helper()
	original, originalStore := userSoftwareCollect, storeAppCollect
	t.Cleanup(func() { userSoftwareCollect, storeAppCollect = original, originalStore })
	storeAppCollect = func() ([]SoftwareItem, error) { return nil, nil }
	userSoftwareCollect = func() ([]SoftwareItem, error) { return items, err }
}

func TestWindowsCollectObservationSourceEvidenceAndGlobalCap(t *testing.T) {
	original := softwareRegistryCollect
	t.Cleanup(func() { softwareRegistryCollect = original })
	stubUserSoftware(t, nil, nil)

	softwareRegistryCollect = func(root registry.Key, path string) ([]SoftwareItem, error) {
		switch {
		case root == registry.LOCAL_MACHINE && path == softwareRegistryPaths[0].path:
			items := make([]SoftwareItem, collectorResultLimit+1)
			for i := range items {
				items[i] = SoftwareItem{Name: fmt.Sprintf("app-%d", i)}
			}
			return items, nil
		case root == registry.LOCAL_MACHINE:
			return nil, registry.ErrNotExist // optional and therefore not applicable
		default:
			return nil, errors.New("access denied")
		}
	}

	got, err := NewSoftwareCollectorWithVersion("8.1.0").CollectObservation()
	if err != nil {
		t.Fatal(err)
	}
	if got.Completeness != SoftwareInventoryPartial || !got.Truncated || got.ItemCount != collectorResultLimit {
		t.Fatalf("observation=%#v", got)
	}
	if len(got.ExpectedSources) != 4 || got.ExpectedSources[0] != SoftwareSourceWindowsHKLM64 || got.ExpectedSources[1] != SoftwareSourceWindowsHKCU {
		t.Fatalf("expected sources=%v", got.ExpectedSources)
	}
	if len(got.FailedSources) != 1 || got.FailedSources[0].Code != SoftwareFailureRegistryReadFailed {
		t.Fatalf("failed sources=%v", got.FailedSources)
	}
}

func TestWindowsCollectObservationAllApplicableSourcesFailed(t *testing.T) {
	original := softwareRegistryCollect
	t.Cleanup(func() { softwareRegistryCollect = original })
	stubUserSoftware(t, nil, errors.New("read failed"))
	storeAppCollect = func() ([]SoftwareItem, error) { return nil, errors.New("read failed") }
	softwareRegistryCollect = func(_ registry.Key, _ string) ([]SoftwareItem, error) {
		return nil, errors.New("read failed")
	}

	got, err := NewSoftwareCollector().CollectObservation()
	if err != nil || got.Completeness != SoftwareInventoryFailed || len(got.FailedSources) != 5 {
		t.Fatalf("observation=%#v err=%v", got, err)
	}
}

func TestWindowsCollectObservationCompleteWhenApplicableSourcesSucceed(t *testing.T) {
	original := softwareRegistryCollect
	t.Cleanup(func() { softwareRegistryCollect = original })
	stubUserSoftware(t, []SoftwareItem{{Name: "Breeze", Version: "1", Scope: SoftwareScopeUser}, {Name: "Breeze", Version: "2", Scope: SoftwareScopeUser}}, nil)
	softwareRegistryCollect = func(root registry.Key, path string) ([]SoftwareItem, error) {
		if root == registry.LOCAL_MACHINE && path == softwareRegistryPaths[0].path {
			return []SoftwareItem{{Name: "Breeze", Version: "1"}}, nil
		}
		return nil, registry.ErrNotExist
	}

	got, err := NewSoftwareCollector().CollectObservation()
	if err != nil || got.Completeness != SoftwareInventoryComplete || len(got.SucceededSources) != 3 || got.SucceededSources[0] != SoftwareSourceWindowsHKLM64 || got.SucceededSources[1] != SoftwareSourceWindowsUsers {
		t.Fatalf("observation=%#v err=%v", got, err)
	}
	// The same version for the device and for a user is one machine-wide row; another version is its own row.
	if len(got.Items) != 2 || got.Items[0].Scope != "" || got.Items[1].Version != "2" || got.Items[1].Scope != SoftwareScopeUser {
		t.Fatalf("items=%#v", got.Items)
	}
}

func TestWindowsUnreadableUserHiveMakesTheInventoryIncomplete(t *testing.T) {
	original := softwareRegistryCollect
	t.Cleanup(func() { softwareRegistryCollect = original })
	softwareRegistryCollect = func(registry.Key, string) ([]SoftwareItem, error) { return nil, nil }
	stubUserSoftware(t, nil, errors.New("access denied"))

	got, err := NewSoftwareCollector().CollectObservation()
	if err != nil || got.Completeness != SoftwareInventoryPartial || len(got.FailedSources) != 1 || got.FailedSources[0].Source != SoftwareSourceWindowsUsers {
		t.Fatalf("observation=%#v err=%v", got, err)
	}
}

func TestWindowsUnreadableStoreAppsMakeTheInventoryIncomplete(t *testing.T) {
	original := softwareRegistryCollect
	t.Cleanup(func() { softwareRegistryCollect = original })
	softwareRegistryCollect = func(registry.Key, string) ([]SoftwareItem, error) { return nil, nil }
	stubUserSoftware(t, nil, nil)
	storeAppCollect = func() ([]SoftwareItem, error) { return nil, errors.New("access denied") }

	got, err := NewSoftwareCollector().CollectObservation()
	if err != nil || got.Completeness != SoftwareInventoryPartial || len(got.FailedSources) != 1 || got.FailedSources[0].Source != SoftwareSourceWindowsAppx {
		t.Fatalf("observation=%#v err=%v", got, err)
	}
}

// Reads the real registry of the machine the test runs on.
func TestWindowsUserHivesOnThisDevice(t *testing.T) {
	source := userSoftwareSource{
		scope: SoftwareScopeUser, loadedHives: loadedUserHives, readHive: readUserHive, profileExists: userProfileExists,
		cachePath: t.TempDir() + `\\user_software.json`,
	}
	if _, err := source.collect(); err != nil {
		t.Fatal(err)
	}
	if _, err := readUserHive("S-1-5-21-1-2-3-4"); !errors.Is(err, errUserHiveNotLoaded) {
		t.Fatalf("an absent hive: err=%v", err)
	}
	if exists, err := userProfileExists("S-1-5-21-1-2-3-4"); err != nil || exists {
		t.Fatalf("an absent profile: exists=%v err=%v", exists, err)
	}
}

// Reads the real Store apps of the machine the test runs on.
func TestWindowsStoreAppsOnThisDevice(t *testing.T) {
	source := userSoftwareSource{
		scope: SoftwareScopeStore, loadedHives: loadedUserHives, readHive: readUserStoreApps,
		profileExists: userProfileExists, cachePath: filepath.Join(t.TempDir(), "user_store_apps.json"),
	}
	items, err := source.collect()
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range lowestAppVersions(items) {
		t.Logf("%s %s (%s)", item.Name, item.Version, item.Vendor)
	}
	if _, err := readUserStoreApps("S-1-5-21-1-2-3-4"); !errors.Is(err, errUserHiveNotLoaded) {
		t.Fatalf("an absent hive: err=%v", err)
	}
}
