package patching

import "github.com/breeze-rmm/agent/internal/macosrelease"

// categoryFeature is the Update Ring category for a feature release. See
// classifyWindowsUpdateCategory for the full list of values.
const categoryFeature = "feature"

// markAppleMajorUpgrades sets the feature category on the entries that offer a
// newer macOS release than installedVersion, so ring rules and blocks on
// feature updates apply to them (#13080). The rest keep their category.
func markAppleMajorUpgrades(patches []AvailablePatch, installedVersion string) {
	for i := range patches {
		if macosrelease.IsMajorUpgrade(patches[i].Title, patches[i].Version, installedVersion) {
			patches[i].Category = categoryFeature
		}
	}
}
