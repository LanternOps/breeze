package patching

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
)

// The package manager of another distribution can be installed as a tool. It has
// no package source there, and would make every scan an incomplete one.
func TestLinuxProvidersAreThoseOfTheMachine(t *testing.T) {
	const packages = "Package: base-files\n"
	for _, tc := range []struct {
		name   string
		tools  []string
		status string   // what dpkg has recorded
		byDpkg []string // tools that came as a dpkg package
		want   []string
	}{
		{name: "Debian", tools: []string{"apt"}, status: packages, byDpkg: []string{"apt"}, want: []string{"apt"}},
		{name: "Debian with dnf", tools: []string{"apt", "dnf"}, status: packages, byDpkg: []string{"apt", "dnf"}, want: []string{"apt"}},
		{name: "Debian with dnf and yum", tools: []string{"apt", "dnf", "yum"}, status: packages, byDpkg: []string{"apt", "dnf", "yum"}, want: []string{"apt"}},
		{name: "Fedora", tools: []string{"dnf", "yum"}, want: []string{"yum"}},
		{name: "Fedora with apt", tools: []string{"apt", "dnf", "yum"}, want: []string{"yum"}},
		{name: "Fedora where dpkg has a package", tools: []string{"apt", "dnf"}, status: packages, want: []string{"apt", "yum"}},
		{name: "old CentOS", tools: []string{"yum"}, want: []string{"yum"}},
		{name: "another distribution with apt", tools: []string{"apt"}},
		{name: "another distribution"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dpkg := t.TempDir()
			files := map[string]string{"status": tc.status}
			for _, tool := range tc.byDpkg {
				files["info/"+tool+".list"] = "/usr/bin/" + tool + "\n"
			}
			if err := os.Mkdir(filepath.Join(dpkg, "info"), 0o755); err != nil {
				t.Fatal(err)
			}
			for name, text := range files {
				if err := os.WriteFile(filepath.Join(dpkg, name), []byte(text), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			lookPath := func(tool string) (string, error) {
				if slices.Contains(tc.tools, tool) {
					return "/usr/bin/" + tool, nil
				}
				return "", exec.ErrNotFound
			}
			if got := NewPatchManager(linuxProviders(lookPath, dpkg)...).ProviderIDs(); !slices.Equal(got, tc.want) {
				t.Fatalf("providers = %v, want %v", got, tc.want)
			}
		})
	}
}
