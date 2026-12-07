package collectors

import "github.com/breeze-rmm/agent/internal/macosrelease"

// markMacOSMajorUpgrades sets the feature category on the softwareupdate
// entries that offer a newer macOS release than installedVersion, so ring
// rules and blocks on feature updates apply to them (#13080). The rest keep
// the category categorizeAppleUpdate gave them.
func markMacOSMajorUpgrades(patches []PatchInfo, installedVersion string) {
	for i := range patches {
		if macosrelease.IsMajorUpgrade(patches[i].Name, patches[i].Version, installedVersion) {
			patches[i].Category = "feature"
		}
	}
}
