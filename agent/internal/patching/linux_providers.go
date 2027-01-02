package patching

import (
	"os"
	"path/filepath"
)

// linuxProviders returns the providers for the package managers of this machine.
// Having a command is not enough: Fedora has a package of apt, and Debian and
// Ubuntu have one of dnf, to build images. Such a tool has no package source, so
// its scans would never count as complete. dpkgDir, the database of dpkg, tells:
// it is empty where dpkg installs nothing, and it has a list of the files of
// each package.
//
// It carries no build tag, like apt.go. Only defaults_linux.go uses it.
func linuxProviders(lookPath func(string) (string, error), dpkgDir string) []PatchProvider {
	providers := []PatchProvider{}

	if _, err := lookPath("apt"); err == nil {
		if status, err := os.Stat(filepath.Join(dpkgDir, "status")); err == nil && status.Size() > 0 {
			providers = append(providers, NewAptProvider())
		}
	}
	for _, tool := range []string{"dnf", "yum"} {
		if _, err := lookPath(tool); err != nil {
			continue
		}
		if _, err := os.Stat(filepath.Join(dpkgDir, "info", tool+".list")); err != nil {
			providers = append(providers, NewYumProvider())
			break
		}
	}

	return providers
}
