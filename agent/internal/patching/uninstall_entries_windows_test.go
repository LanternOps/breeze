//go:build windows

package patching

import "testing"

// Reads the real registry of the CI runner: every machine-wide Uninstall entry
// must carry the subkey name and view it was read from, because a `missing`
// outcome is corroborated by that exact key being gone (#14130).
func TestUninstallEntriesRecordKeyName(t *testing.T) {
	entries, err := platformUninstallEntries()
	if err != nil {
		t.Fatalf("platformUninstallEntries: %v", err)
	}
	if len(entries) == 0 {
		t.Fatal("no Uninstall entries on this machine; the test proves nothing")
	}
	for _, e := range entries {
		if e.KeyName == "" {
			t.Errorf("entry %q has no KeyName", e.DisplayName)
		}
		if e.View != "64" && e.View != "32" {
			t.Errorf("entry %q has view %q", e.DisplayName, e.View)
		}
	}
}
