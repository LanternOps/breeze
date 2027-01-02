package patching

import "testing"

func TestMarkAppleMajorUpgrades(t *testing.T) {
	patches := []AvailablePatch{
		{ID: "macOS Tahoe 26.1-25B78", Title: "macOS Tahoe 26.1", Version: "26.1"},
		{ID: "macOS Sequoia 15.7.2-24G325", Title: "macOS Sequoia 15.7.2", Version: "15.7.2"},
		{ID: "Safari26.1VenturaAuto-26.1", Title: "Safari", Version: "26.1"},
	}
	markAppleMajorUpgrades(patches, "15.7.1")
	want := []string{"feature", "", ""}
	for i, w := range want {
		if patches[i].Category != w {
			t.Errorf("%s category = %q, want %q", patches[i].ID, patches[i].Category, w)
		}
	}
}
