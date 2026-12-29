package patching

import "strings"

// RegistryRef is one machine-wide Uninstall key recorded in the before-read of
// a verified install (#14130). A `missing` outcome needs at least one recorded
// key and every recorded key gone afterwards: winget's own negative alone is
// never enough. Per-user (HKCU) keys are not read, so a package with no
// machine-wide key can end `unverified` but never `missing`.
type RegistryRef struct {
	View        string `json:"view"` // "64" | "32"
	KeyName     string `json:"keyName"`
	DisplayName string `json:"displayName"`
}

// matchUninstallEntries returns the Uninstall keys whose DisplayName equals
// displayName (trimmed, case-insensitive). winget's Name cell is the installed
// app's display name, so this finds the keys of the app winget associates with
// the package id. A registry read error is returned, never an empty match.
func matchUninstallEntries(displayName string) ([]RegistryRef, error) {
	want := uninstallNameKey(displayName)
	if want == "" {
		return nil, nil
	}
	entries, err := readUninstallEntries()
	if err != nil {
		return nil, err
	}
	var refs []RegistryRef
	for _, e := range entries {
		if uninstallNameKey(e.DisplayName) == want {
			refs = append(refs, RegistryRef{View: e.View, KeyName: e.KeyName, DisplayName: strings.TrimSpace(e.DisplayName)})
		}
	}
	return refs, nil
}

// registryRefsGone reports whether every recorded key is gone AND no entry
// with a recorded DisplayName remains under any key. With nothing recorded it
// is false: there is nothing to corroborate a negative with. A read error is
// returned with false, never treated as gone.
func registryRefsGone(refs []RegistryRef) (bool, error) {
	if len(refs) == 0 {
		return false, nil
	}
	entries, err := readUninstallEntries()
	if err != nil {
		return false, err
	}
	keys := make(map[[2]string]struct{}, len(refs))
	names := make(map[string]struct{}, len(refs))
	for _, r := range refs {
		if r.KeyName != "" {
			keys[[2]string{r.View, r.KeyName}] = struct{}{}
		}
		if n := uninstallNameKey(r.DisplayName); n != "" {
			names[n] = struct{}{}
		}
	}
	for _, e := range entries {
		if _, ok := keys[[2]string{e.View, e.KeyName}]; ok && e.KeyName != "" {
			return false, nil
		}
		if _, ok := names[uninstallNameKey(e.DisplayName)]; ok {
			return false, nil
		}
	}
	return true, nil
}
