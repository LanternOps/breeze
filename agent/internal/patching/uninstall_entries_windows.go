//go:build windows

package patching

import (
	"errors"
	"fmt"
	"strings"

	"golang.org/x/sys/windows/registry"
)

// Machine-wide Uninstall keys: the 64-bit view and the 32-bit (WOW6432Node)
// view. winget is listed with --scope machine and Chocolatey installs
// machine-wide, so per-user keys are not read.
var uninstallRegistryPaths = []struct{ path, view string }{
	{`SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall`, "64"},
	{`SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall`, "32"},
}

// platformUninstallEntries reads DisplayName, DisplayVersion and InstallDate
// from every machine-wide Uninstall key. A missing view (32-bit Windows has
// no WOW6432Node), or a key removed between listing and opening it, is
// skipped. Any other failure, including a key that cannot be opened, returns
// an error and no entries, so a partial read cannot make an ambiguous name
// look unique.
func platformUninstallEntries() ([]uninstallEntry, error) {
	var entries []uninstallEntry
	unreadable, total := 0, 0
	var firstErr error
	for _, view := range uninstallRegistryPaths {
		path := view.path
		key, err := registry.OpenKey(registry.LOCAL_MACHINE, path, registry.READ)
		if err != nil {
			if errors.Is(err, registry.ErrNotExist) {
				continue
			}
			return nil, fmt.Errorf("open HKLM\\%s: %w", path, err)
		}
		names, err := key.ReadSubKeyNames(-1)
		if err != nil {
			_ = key.Close()
			return nil, fmt.Errorf("list HKLM\\%s: %w", path, err)
		}
		total += len(names)
		for _, name := range names {
			sub, err := registry.OpenKey(key, name, registry.QUERY_VALUE)
			if err != nil {
				if !errors.Is(err, registry.ErrNotExist) {
					unreadable++
					if firstErr == nil {
						firstErr = fmt.Errorf("HKLM\\%s\\%s: %w", path, name, err)
					}
				}
				continue
			}
			displayName, nameErr := registryDisplayName(sub)
			if nameErr != nil {
				_ = sub.Close()
				unreadable++
				if firstErr == nil {
					firstErr = fmt.Errorf("HKLM\\%s\\%s DisplayName: %w", path, name, nameErr)
				}
				continue
			}
			entry := uninstallEntry{
				DisplayName:    displayName,
				DisplayVersion: registryString(sub, "DisplayVersion"),
				InstallDate:    registryString(sub, "InstallDate"),
				KeyName:        name,
				View:           view.view,
			}
			_ = sub.Close()
			// Kept even without a DisplayName (#14130): a key recorded before
			// an install must still count as present when its DisplayName is
			// gone or empty. Name matching never matches an empty name.
			entries = append(entries, entry)
		}
		_ = key.Close()
	}
	if unreadable > 0 {
		return nil, fmt.Errorf("%d of %d Uninstall keys could not be opened (first: %w)", unreadable, total, firstErr)
	}
	return entries, nil
}

// registryDisplayName reads DisplayName. A missing value or one of another
// type reads as "" (the key is not an app to match by name); any other error
// is returned, so an unreadable value never makes a recorded key look gone.
func registryDisplayName(key registry.Key) (string, error) {
	val, _, err := key.GetStringValue("DisplayName")
	switch {
	case err == nil:
		return strings.TrimSpace(val), nil
	case errors.Is(err, registry.ErrNotExist), errors.Is(err, registry.ErrUnexpectedType):
		return "", nil
	default:
		return "", err
	}
}

func registryString(key registry.Key, name string) string {
	val, _, err := key.GetStringValue(name)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(val)
}
