package backup

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func shortPath(t *testing.T, path string) string {
	t.Helper()
	from, err := windows.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	buf := make([]uint16, 1024)
	n, err := windows.GetShortPathName(from, &buf[0], uint32(len(buf)))
	if err != nil {
		t.Fatal(err)
	}
	return windows.UTF16ToString(buf[:n])
}

// A selected junction is recorded and reported like a selected symlink.
func TestLinkedRootJunction(t *testing.T) {
	for name, tc := range map[string]struct {
		also     func(link, real string) string
		excludes []string
		noted    bool
	}{
		"alone":                             {noted: true},
		"its folder selected":               {also: func(_, real string) string { return real }},
		"its folder in another case":        {also: func(_, real string) string { return strings.ToUpper(real) }},
		"its folder by its short name":      {also: func(_, real string) string { return shortPath(t, real) }},
		"its folder with a device prefix":   {also: func(_, real string) string { return `\\?\` + real }},
		"a folder above selected":           {also: func(_, real string) string { return filepath.Dir(real) }},
		"a folder above, folder excluded":   {also: func(_, real string) string { return filepath.Dir(real) }, excludes: []string{"The Real Folder/**"}, noted: true},
		"content selected through the link": {also: func(link, _ string) string { return filepath.Join(link, "sub") }},
		"the same in another case":          {also: func(link, _ string) string { return strings.ToUpper(filepath.Join(link, "sub")) }},
		"another folder selected":           {also: func(link, _ string) string { return filepath.Join(filepath.Dir(link), "other") }, noted: true},
	} {
		t.Run(name, func(t *testing.T) {
			base, err := folderBehind(t.TempDir()) // with long names
			if err != nil {
				t.Fatal(err)
			}
			real, link := filepath.Join(base, "data", "The Real Folder"), filepath.Join(base, "jun")
			for _, dir := range []string{filepath.Join(real, "sub"), filepath.Join(base, "other")} {
				settledFile(t, mkdirs(t, dir), "f", "data")
			}
			makeJunction(t, link, real)
			cfg, want := BackupConfig{Paths: []string{link}}, ""
			if tc.also != nil {
				cfg.Paths = append(cfg.Paths, tc.also(link, real))
			}
			if tc.noted {
				want = "1" + linkedRootNote + link + " (leads to " + real + ")"
			}
			if _, err := os.Lstat(cfg.Paths[len(cfg.Paths)-1]); err != nil {
				t.Fatal(err)
			}
			settledFile(t, base, "file", "a backup needs one") // a junction is no file
			cfg.Paths = append(cfg.Paths, filepath.Join(base, "file"))
			runSelection(t, cfg, tc.excludes, func(t *testing.T, job *BackupJob, s *Snapshot) {
				if job.Warning != want || job.Status != jobStatusCompleted {
					t.Errorf("status %s, warning %q\nwant %q", job.Status, job.Warning, want)
				}
				if len(s.Junctions) != 1 {
					t.Errorf("junctions %+v", s.Junctions)
				}
			})
		})
	}
}
