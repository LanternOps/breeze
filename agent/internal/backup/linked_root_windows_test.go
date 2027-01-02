package backup

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/vss"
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

// A selected junction is recorded and reported like a selected symlink. The
// names of the subtests get into the paths, and cmd takes a comma, a semicolon
// or an equals sign there for the end of an argument.
func TestLinkedRootJunction(t *testing.T) {
	for name, tc := range map[string]struct {
		also     func(link, real string) string
		excludes []string
		noted    bool
	}{
		"alone":                                  {noted: true},
		"its folder selected":                    {also: func(_, real string) string { return real }},
		"its folder in another case":             {also: func(_, real string) string { return strings.ToUpper(real) }},
		"its folder by its short name":           {also: func(_, real string) string { return shortPath(t, real) }},
		"its folder with a device prefix":        {also: func(_, real string) string { return `\\?\` + real }},
		"a folder above selected":                {also: func(_, real string) string { return filepath.Dir(real) }},
		"a folder above but its folder excluded": {also: func(_, real string) string { return filepath.Dir(real) }, excludes: []string{"The Real Folder/**"}, noted: true},
		"content selected through the link":      {also: func(link, _ string) string { return filepath.Join(link, "sub") }},
		"the same in another case":               {also: func(link, _ string) string { return strings.ToUpper(filepath.Join(link, "sub")) }},
		"another folder selected":                {also: func(link, _ string) string { return filepath.Join(filepath.Dir(link), "other") }, noted: true},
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

// runWithoutFiles backs up a selection that holds no file, from the live
// volume and through a shadow copy. The live volume by its device name stands
// for the copy.
func runWithoutFiles(t *testing.T, path, want string) {
	t.Helper()
	volume := filepath.VolumeName(path)
	flush := flushRegistryBeforeSnapshot
	t.Cleanup(func() { flushRegistryBeforeSnapshot = flush })
	flushRegistryBeforeSnapshot = func() {}
	for _, pass := range eachFilePass {
		for name, session := range map[string]*vss.VSSSession{"live": nil, "shadow copy": {ShadowPaths: map[string]string{volume: `\\?\` + volume}}} {
			t.Run(pass+"/"+name, func(t *testing.T) {
				t.Setenv("BREEZE_BACKUP_FILE_PASS", pass)
				store := newMockProvider()
				cfg := BackupConfig{Provider: store, Paths: []string{path}, StagingDir: t.TempDir(), AgentID: "agent"}
				if session != nil {
					cfg.VSSEnabled, cfg.VSSProvider = true, &fakeVSSProvider{session: session}
				}
				// Should the walk go through a mount point, it ends right there.
				job, err := NewBackupManager(cfg).RunBackupContext(t.Context(), []string{"/*"})
				if err != nil || job.Status != jobStatusSkipped || job.Snapshot != nil || len(store.files) != 0 {
					t.Fatalf("%v, status %s, snapshot %+v, %d objects", err, job.Status, job.Snapshot, len(store.files))
				}
				if job.Warning != want && !strings.HasPrefix(job.Warning, want+"; 1 reparse point(s) were not backed up") {
					t.Errorf("warning %q\nwant    %q", job.Warning, want)
				}
			})
		}
	}
}

// A junction is no file entry, so alone it makes no snapshot at all.
func TestLinkedRootJunctionAlone(t *testing.T) {
	base, err := folderBehind(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	real, link := mkdirs(t, filepath.Join(base, "real")), filepath.Join(base, "jun")
	settledFile(t, real, "f", "data")
	makeJunction(t, link, real)
	runWithoutFiles(t, link, "1"+linkedRootNote+link+" (leads to "+real+")")
}

// The walk does not enter a volume that is mounted in a folder. Mounting needs
// an administrator. The system volume is mounted a second time.
func TestLinkedRootMountedVolume(t *testing.T) {
	// Not t.TempDir: its cleanup removes everything below.
	dir, err := os.MkdirTemp("", "mounted-root")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(dir) }) // Only the empty folder.
	if dir, err = folderBehind(dir); err != nil {
		t.Fatal(err)
	}
	drive := filepath.VolumeName(dir)
	from, err1 := windows.UTF16PtrFromString(drive + `\`)
	at, err2 := windows.UTF16PtrFromString(dir + `\`)
	if err := errors.Join(err1, err2); err != nil {
		t.Fatal(err)
	}
	volume := make([]uint16, windows.MAX_PATH)
	if err := windows.GetVolumeNameForVolumeMountPoint(from, &volume[0], uint32(len(volume))); err != nil {
		t.Skipf("no name of the volume: %v", err)
	}
	if err := windows.SetVolumeMountPoint(at, &volume[0]); err != nil {
		t.Skipf("cannot mount a volume in a folder: %v", err)
	}
	t.Cleanup(func() { // Runs before the folder is removed.
		if err := windows.DeleteVolumeMountPoint(at); err != nil {
			t.Error(err)
		}
	})
	want := "1" + mountedRootNote + dir + " (drive " + drive + ")"
	runWithoutFiles(t, dir, want)

	// No backup of a whole drive here: only what the report makes of it.
	for name, tc := range map[string]struct{ also, want string }{
		"the drive":                {drive + `\`, ""},
		"the volume by its name":   {windows.UTF16ToString(volume), ""},
		"a folder through it":      {filepath.Join(dir, "Windows"), ""},
		"the folder that holds it": {filepath.Dir(dir), want},
	} {
		job := &BackupJob{}
		reportLinkedRoots(t.Context(), job, []linkedRoot{{index: 0, mountPoint: true}}, []string{dir, tc.also}, nil)
		if job.Warning != tc.want {
			t.Errorf("%s: warning %q, want %q", name, job.Warning, tc.want)
		}
	}

	// What lies on the volume is not reached from around the mount point.
	looks := pathLooks{t.Context(), map[string]os.FileInfo{}}
	if looks.selectedAround(filepath.Join(dir, "Windows"), []string{filepath.Dir(dir)}, nil) {
		t.Error("the walk of the folder around it does not enter the mounted volume")
	}
}
