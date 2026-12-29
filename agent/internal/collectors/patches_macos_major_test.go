package collectors

import "testing"

func TestMarkMacOSMajorUpgrades(t *testing.T) {
	patches := []PatchInfo{
		{Name: "macOS Tahoe 26.1", Version: "26.1", Category: "system"},
		{Name: "macOS Sequoia 15.7.2", Version: "15.7.2", Category: "system"},
		{Name: "Safari", Version: "26.1", Category: "application"},
	}
	markMacOSMajorUpgrades(patches, "15.7.1")
	want := []string{"feature", "system", "application"}
	for i, w := range want {
		if patches[i].Category != w {
			t.Errorf("%s category = %q, want %q", patches[i].Name, patches[i].Category, w)
		}
	}
}
